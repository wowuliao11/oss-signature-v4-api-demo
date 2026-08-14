# OSS Signature V4 + API 直传分片 Demo

这个 Demo 不使用 `ali-oss`、STS、ARN 或其他 npm 依赖。

```text
前端
  ├─ 请求 Node.js 获取某个 OSS API 的 Signature V4 签名
  └─ 直接请求 OSS：Initiate / UploadPart / Complete / Abort

Node.js
  └─ 只生成签名，不接收文件分片
```

## 运行

Node.js 18+：

编辑 `.env`：

```dotenv
# Region 使用 cn-xxx，不要写成 oss-cn-xxx
OSS_REGION=cn-hangzhou
OSS_BUCKET=YOUR_BUCKET
OSS_ENDPOINT=oss-cn-hangzhou.aliyuncs.com
OSS_ACCESS_KEY_ID=YOUR_RAM_USER_ACCESS_KEY_ID
OSS_ACCESS_KEY_SECRET=YOUR_RAM_USER_ACCESS_KEY_SECRET
PORT=3001
```

启动：

```bash
cd oss-signature-v4-api-demo
npm start
```

服务启动时会读取同目录 `.env`。如果系统环境变量已存在，则系统环境变量优先；如果之前执行过旧的 `export OSS_REGION=oss-cn-shanghai`，需要先 `unset`，否则它会覆盖 `.env`。

打开 <http://localhost:3001>。

## 上传流程

1. 前端请求 `POST /api/upload/init`。
2. Node.js 生成 `objectKey`，返回 `InitiateMultipartUpload` 的签名请求，但不调用 OSS。
3. 前端直接把初始化请求发送到 OSS，得到 `UploadId`。
4. 每个分片前端请求 `POST /api/upload/sign-part` 获取签名。
5. 前端直接向 OSS 发 `UploadPart`，Node.js 不接触分片内容。
6. 前端收集每个分片的 `ETag`。
7. 前端请求 `POST /api/upload/sign-complete`，Node.js 生成合并 XML 并签名。
8. 前端直接向 OSS 发 `CompleteMultipartUpload`。
9. 取消时，前端获取 `AbortMultipartUpload` 签名并直接请求 OSS。

## 关键点

- `server.js` 使用 Node.js 内置 `crypto` 实现 OSS4-HMAC-SHA256。
- `UploadPart` 使用 `UNSIGNED-PAYLOAD`，因此服务端不需要接收或计算分片内容 hash。
- 服务端只签发当前任务 Object Key 下的请求。
- 前端收到的签名是单次 API 请求签名，不是可以任意调用 OSS 的长期 Token。
- 当前任务使用内存 `Map`，仅用于 Demo；生产需要数据库/Redis 保存任务、用户、Object Key 和 UploadId。
- 当前示例分片大小为 100 KiB，串行上传，便于验证协议；生产可并发请求签名和上传，但要限制并发数。

## RAM 权限

因为没有 STS，Node.js 使用的是服务端 RAM 用户 AK/SK。该 RAM 用户只应有必要的 OSS 权限，并限制在上传前缀：

```text
uploads/*
```

AK/SK 只能存在服务端，绝不能返回到小程序。

## OSS CORS

Bucket CORS 至少允许前端来源，并允许：

- `POST`
- `PUT`
- `DELETE`
- `OPTIONS`
- `Authorization`
- `x-oss-date`
- `x-oss-content-sha256`
- `content-type`

同时暴露：

- `ETag`
- `x-oss-request-id`

## 注意

第一个参考链接当前页面主要是 POST V4 / PostObject 表单签名；本 Demo 使用的是 OSS Multipart API 的 `Authorization: OSS4-HMAC-SHA256 ...` 请求签名。

参考：

- <https://help.aliyun.com/zh/oss/developer-reference/signature-version-4-recommend>
- <https://help.aliyun.com/zh/oss/developer-reference/initiatemultipartupload>
- <https://help.aliyun.com/zh/oss/developer-reference/uploadpart>
- <https://help.aliyun.com/zh/oss/developer-reference/multipart-upload>
