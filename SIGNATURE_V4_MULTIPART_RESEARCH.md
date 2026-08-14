# OSS Signature V4 + API 分片上传调研

> 调研日期：2026-03-09
> 
> 背景：由于部分小程序生态不适合直接使用浏览器端 OSS SDK，评估使用 OSS HTTP API + Signature V4 签名实现分片上传。

## 结论先行

### 是否可以分片上传

**可以。** Signature V4 只是 OSS HTTP 请求的身份认证方式，不改变 Multipart Upload API 本身。可以按 OSS API 顺序完成：

```text
POST ?uploads
  → 获得 UploadId

PUT ?partNumber=N&uploadId=...
  → 上传每个分片，记录 ETag

POST ?uploadId=...
  → 提交 XML，完成合并

DELETE ?uploadId=...
  → 取消并清理未完成任务
```

这些 API 请求都可以使用 Signature V4 的 `Authorization` 请求头签名。

### 是否需要 ARN

**不必然需要。**

如果由 Node.js 服务端保存一个权限受限的 RAM 用户 AccessKey/Secret，并用它直接给 OSS API 请求计算 Signature V4：

```text
Node.js 长期 AK/SK
  └─ 计算每个 OSS API 请求的 V4 Authorization
```

则不需要 `AssumeRole`、STS 或 `OSS_ROLE_ARN`。

但长期 AK/SK 必须只存在服务端，不能返回给小程序。权限必须由 RAM 用户策略、Bucket Policy 和服务端业务校验限制。

### 是否可以不安装外部依赖

**协议层面可以。** Node.js 内置模块已经足够完成主要工作：

- `node:crypto`：HMAC-SHA256、SHA256、派生 Signing Key。
- `node:https` 或 Node 18+ 的 `fetch`：发送 HTTP 请求。
- `URL`、`URLSearchParams`：规范化 URL 和 Query String。
- `Buffer`：读取/发送分片数据。

但是，手写协议的正确性成本明显高于使用 OSS SDK：Canonical URI、Query 排序、Header 小写化、空格编码、Payload Hash、时间偏差、ETag/XML 处理都必须严格符合文档。

## 一个重要的文档辨析

用户提供的第一个链接当前页面标题为 **POST V4 签名**，其内容重点是 `PostObject` 表单上传：

- `x-oss-signature-version`
- `x-oss-credential`
- `x-oss-date`
- `x-oss-signature`
- `policy`
- `content-length-range`
- `conditions`

它可以限制表单上传的 Bucket、Object 前缀、有效期、大小和 Content-Type，但它不是 Multipart Upload API 的每个 HTTP 请求的 `Authorization` Header 签名示例。

因此要区分两种方案：

| 方案 | 是否 Multipart API | 是否适合当前目标 |
|---|---:|---|
| POST V4 + `PostObject` | 否，单次表单上传 | 适合普通单对象直传，不是分片 API |
| Signature V4 Authorization + Multipart API | 是 | **适合实现分片上传** |
| STS + `ali-oss.multipartUpload` | 是 | 代码量最小，但依赖 SDK/生态支持 |

如果小程序只能使用 HTTP 请求而不能使用 `ali-oss`，目标应是第二种：**服务端签发或代发每个 Multipart API 请求的 V4 签名**。

## 推荐的无 ARN 实现方式

### 方案 A：Node.js 代理所有分片（最容易正确）

```text
小程序
  └─ POST /upload/init
       └─ Node.js 用 AK/SK 签名 InitiateMultipartUpload
            └─ OSS 返回 UploadId

小程序
  └─ POST /upload/part
       └─ Node.js 接收一个分片
            └─ Node.js 用 V4 签名 UploadPart
                 └─ OSS 返回 ETag

小程序
  └─ POST /upload/complete
       └─ Node.js 用 V4 签名 CompleteMultipartUpload
```

优点：

- 小程序不接触任何 OSS 密钥。
- Node.js 可以在入口校验用户、文件大小、分片序号和任务归属。
- 不需要 ARN、STS 或前端 SDK。
- Node.js 内置 `crypto` 可以实现签名。

缺点：

- 所有分片都经过 Node.js，带宽、连接数和横向扩展成本较高。
- 后端需要处理分片流，不能把大文件一次性读入内存。
- 对超大文件来说，性能不如 OSS 直传。

这是最稳妥的“小程序兼容方案”，但它不是直传。

### 方案 B：Node.js 签名，小程序直传 OSS

```text
小程序
  └─ 请求 Node.js 获取某个具体 OSS 请求的签名信息
       └─ Node.js 根据具体 Method/Path/Query/Header/Payload 计算 V4 签名
            └─ 小程序直接请求 OSS
```

Multipart 的每个动作都需要单独处理：

1. 初始化请求签名。
2. 每个 `UploadPart` 请求签名。
3. 完成请求签名。
4. 取消请求签名。

关键难点是 `UploadPart` 的请求签名和请求体绑定：签名输入包含请求方法、Canonical URI、Canonical Query、参与签名的 Header 和 Payload Hash。服务端如果不知道小程序实际发送的分片内容，就不能随意预先签出一个与内容不匹配的签名。

可选做法：

- 小程序先计算分片 SHA-256，再把 hash 和请求参数交给 Node.js 签名。
- Node.js 代理上传分片，避免把 Payload Hash 签发流程暴露给小程序。
- 如果选择 OSS 文档明确支持的预签名 URL/Query 签名，按具体 API 规则逐个生成，不能把 POST Policy 签名当作 Multipart API 签名。

这个方案可以做到小程序直传，但实现复杂度显著高于 STS + SDK。

## Multipart API 所需的最小服务端接口

建议业务接口仍由 Node.js 控制：

```text
POST /api/uploads
POST /api/uploads/:id/parts/:partNumber
POST /api/uploads/:id/complete
POST /api/uploads/:id/abort
```

服务端保存：

```text
uploadTaskId
userId
bucket
objectKey
uploadId
expectedSize
expectedContentType
partSize
receivedParts[number, etag, size]
status
```

### 初始化

服务端生成不可预测的 Object Key：

```text
uploads/{userId}/{taskId}/file.ext
```

然后签名并调用：

```http
POST /object-key?uploads
```

从 OSS 响应中取得 `UploadId`，写入数据库。

### 上传分片

服务端只接受当前任务对应的：

```text
partNumber
chunk
chunkSize
chunkHash（可选）
```

服务端校验：

- 当前用户拥有这个任务。
- `partNumber` 在 1 到 10,000 范围内。
- 分片大小符合任务的 `partSize`；最后一个分片允许更小。
- 总大小不超过任务预登记大小。
- 不能覆盖已经完成的任务。

然后请求 OSS：

```http
PUT /object-key?partNumber=1&uploadId=...
```

保存 OSS 返回的 `ETag`，完成时不能让客户端随意提交未经校验的 ETag 列表。

### 完成

服务端根据数据库中保存的分片生成 `CompleteMultipartUpload` XML：

```xml
<CompleteMultipartUpload>
  <Part>
    <PartNumber>1</PartNumber>
    <ETag>"etag-1"</ETag>
  </Part>
  <Part>
    <PartNumber>2</PartNumber>
    <ETag>"etag-2"</ETag>
  </Part>
</CompleteMultipartUpload>
```

服务端签名并调用 OSS 完成合并，随后用 `HeadObject` 校验最终对象大小和元数据，再把任务置为 `COMPLETED`。

## Signature V4 的核心计算

普通 API Header 签名的核心结构是：

```text
CanonicalRequest
  = HTTPMethod
  + CanonicalURI
  + CanonicalQueryString
  + CanonicalHeaders
  + SignedHeaders
  + HashedPayload

StringToSign
  = OSS4-HMAC-SHA256
  + x-oss-date
  + date/region/oss/aliyun_v4_request
  + SHA256(CanonicalRequest)

SigningKey
  = HMAC("aliyun_v4_request", HMAC("oss", HMAC(region, HMAC(date, AccessKeySecret))))

Signature
  = HMAC(SigningKey, StringToSign)
```

请求头中的凭证类似：

```http
Authorization: OSS4-HMAC-SHA256 Credential=AKID/20260309/cn-hangzhou/oss/aliyun_v4_request, SignedHeaders=host;x-oss-content-sha256;x-oss-date, Signature=...
x-oss-date: 20260309T120000Z
x-oss-content-sha256: <payload-sha256>
```

实际开发必须以阿里云 Signature V4 文档中的 Canonical URI、Query、Header 和 Payload 规则为准，不要根据其他云厂商的 V4 签名实现直接套用。

## 权限和安全

不使用 ARN 时，安全边界变为：

```text
RAM 用户最小权限
  + 服务端只允许当前用户操作自己的 uploadTask
  + 服务端服务端生成 objectKey
  + 服务端保存并校验 UploadId/ETag
  + API 请求签名不返回 AccessKeySecret
  + 上传完成后 HeadObject 校验
  + 超期任务 Abort 和清理
```

尤其要注意：

- “不用 ARN”不等于“不要权限控制”。
- 永久 AK/SK 只能放在服务端密钥管理系统或安全环境变量中。
- 不能把 AK/SK、SigningKey 或可长期复用的签名逻辑下发到小程序。
- 如果服务端返回一个权限过宽、有效期过长的预签名 URL，泄露后仍可被滥用。
- API Signature V4 主要保证请求认证和完整性，不自动完成文件类型、大小、业务用户归属校验。

## 最终建议

### 如果优先考虑安全和小程序兼容

选 **方案 A：Node.js 代理 Multipart API**：

- 无 ARN。
- 无外部依赖也可以实现。
- 小程序只和业务服务交互。
- 由后端统一控制任务、分片、大小、类型和权限。

代价是文件流量经过 Node.js。

### 如果优先考虑大文件性能

选 **方案 B：服务端签名 + 小程序直传 OSS**，但要先做一个最小签名验证实验：

1. Node.js 内置 `crypto` 签名 `InitiateMultipartUpload`。
2. 验证 `UploadId` 返回。
3. 验证一个分片的 Payload Hash 与 `UploadPart` 签名。
4. 验证 `CompleteMultipartUpload` XML 签名。
5. 再决定是否允许小程序直传。

不要直接把用户提供的 POST V4 签名页面当作 Multipart API 签名方案；它主要对应 `PostObject` 表单上传。

## 参考来源

1. 阿里云 OSS：《Signature V4 / POST V4 签名》：
   <https://help.aliyun.com/zh/oss/developer-reference/signature-version-4-recommend>
2. 阿里云 OSS：《InitiateMultipartUpload》：
   <https://help.aliyun.com/zh/oss/developer-reference/initiatemultipartupload>
3. 阿里云 OSS：《UploadPart》：
   <https://help.aliyun.com/zh/oss/developer-reference/uploadpart>
4. 阿里云 OSS：《CompleteMultipartUpload》：
   <https://help.aliyun.com/zh/oss/developer-reference/completemultipartupload>
5. 阿里云 OSS：《AbortMultipartUpload》：
   <https://help.aliyun.com/zh/oss/developer-reference/abortmultipartupload>
6. 阿里云 OSS：《分片上传》：
   <https://help.aliyun.com/zh/oss/user-guide/multipart-upload>
7. 阿里云 OSS 官方 RAM Policy 示例：
   <https://help.aliyun.com/zh/oss/common-examples-of-ram-policies>

## 一句话结论

**Signature V4 + Multipart API 可以实现分片上传，也可以不使用 ARN 和 OSS SDK；但“无外部依赖”只是 Node.js 代码层面的可行性，不代表实现简单。小程序场景下，最稳妥的是 Node.js 代理分片 API；若要求直传 OSS，则需要逐请求正确处理 V4 签名和 Payload Hash。**
