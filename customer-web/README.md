# milo 顾客网页端

本轮只做独立网页端及本地体验，不需要小程序。没有购买、部署、连接阿里云，也没有修改现有小程序、云函数、店主后台和打印助手。

## 本地打开

在项目根目录运行 `node customer-web/serve.cjs`，打开 <http://127.0.0.1:8091/>。不要直接双击 HTML：文件处理 Worker 和本机订单存储需要 HTTP 环境。`MILO_WEB_PORT` 可以改端口。服务仅监听本机，不向局域网开放。

默认是**本地体验模式**：

- 真正读取 PDF 内容页数；PNG/JPG/JPEG 转成带留白的一页 A4 PDF；支持逐份预览。
- 复用 `shared/quote.js` 的价格、范围、份数、双面尾页与配送费计算，不手输页数。
- 文件规格、称呼、电话、自取/配送、北京时间未来七天预约、备注、订单确认与同意提交。
- 成功下单的订单和打印 PDF 在同一个 IndexedDB 事务中保存在当前浏览器，可以刷新后查看。只有请求 ID 写入 localStorage，联系方式不写入 localStorage；联系方式与文件在确认同意后写入 IndexedDB。
- 本地订单预览 `admin-preview.html` 与顾客端同源，能读到这些订单及文件。它是本机演示，不是现有店主后台，其他设备或浏览器看不到。
- 未接支付，不显示模拟到账，不触发打印；Office 文件提示需要服务器转换，不捏造价格。
- 处理失败可重试或移除；所有文件处理及规格有效后才能确认。下单锁定请求 ID；响应不确定时先查询原结果，不自动换 ID 重复建单。
- 文件按上传后 24 小时清理，自动清理保留订单数据；但浏览器也可能整体清理本机存储，因此本地订单不能作为正式档案。体验结束可在本地订单预览中确认清除全部体验记录。

## 阿里云接入边界

等用户登录阿里云后，再确定实际服务器、域名、HTTPS、OSS 私有存储、数据库、Office 转换服务和备份方式。本轮没有创建云资源，也未作云端联调。

建议网页和接口采用同一域名：网页静态文件放在站点根目录，接口由 `/api` 反向代理。此处不预设机器规格、地域、价格或购买动作。`config.js` 的 `apiBase` 默认为空；未来填写 `/api` 后启用服务器接口，**不能只填地址就认为已完成上线**。

服务端需要实现下列契约，并独立验证文件归属、文件内容和价格。网页不能持有阿里云 AccessKey、OSS 长期密钥、后台暗号或数据库凭据。

| 接口 | 请求 / 响应 |
| --- | --- |
| `GET /api/session` | 初始化会话：种下 HttpOnly / Secure / SameSite Cookie，响应 `{csrfToken}`。前端缓存该结果，所有非 GET 请求携带 `X-CSRF-Token` 头；服务端须校验 Origin/CSRF 与会话归属。会话初始化失败时前端提示刷新。 |
| `GET /api/shop` | 响应 `{open: true}`；查询失败时网页不允许正式下单。 |
| `POST /api/uploads` | `multipart/form-data` 的 `file`；在处理完成后返回 `{state:'ready', uploadId, pages, previewUrl, uploadedAt}`；uploadedAt 为服务端确认原文件上传成功的时间，副本共享 24 小时到期时间。原文件→最终 PDF→实际页数都由服务器处理；当前前端等待时间 90 秒。超时应可重传，未引用文件需服务器按留存规则清理。`previewUrl` 必须同源并校验当前会话，不得暴露永久公开 OSS 地址。 |
| `POST /api/quotes` | `{files:[{id,uploadId,name,pages,copies,color,doubleSided,printRange}],pickupMode,customerName,phone,address,remark,pickupAt,pickupTimezone}`；响应 `{quoteId,subtotalCents,deliveryFeeCents,totalPriceCents,expiresAt}`。服务器忽略客户端自报页数、价格和名称作为归属证据；验证 uploadId 本人归属，读取已转换 PDF，独立计算金额，绑定规格与有效期。 |
| `POST /api/orders` | 上述下单内容＋`quoteId`＋稳定 `requestId`。响应 `{state:'succeeded',order}`；`order` 至少含 `id,files,totalPriceCents,createdAt,status,paymentStatus` 与取件信息。服务器原子保存订单和文件快照，验证报价未过期、内容未变化。 |
| `GET /api/orders/by-request/:requestId` | 只能查询本人请求。响应 `{state:'succeeded',order}` 或 `{state:'processing'\|'unknown'\|'failed'\|'not_found'}`。`not_found`/`failed` 必须保证原请求以后也不会迟到提交，否则不能让用户重建单。 |
| `GET /api/orders` | 基于当前会话，只返回本人订单 `{orders:[...]}`，包含订单与收款状态。本轮前端读列表，未来服务器可按实际数据量增加分页。 |
| `POST /api/orders/:id/actions` | 本人订单操作。body `{action:'userCancelOrder'\|'withdrawCancellation', data:{operationId, expectedRevision, expectedQuoteVersion, reason? \| cancellationId?}}`；`operationId` 为客户端生成的稳定幂等键，服务端须据此去重并校验 revision/quoteVersion 未变化，只允许操作本人订单。响应更新后的订单或状态；明确拒绝返回 4xx（前端据此清除待重试操作），超时/5xx 保留原操作供重试，不得换 ID 重复提交。 |

会话由服务器使用 HttpOnly、Secure、SameSite Cookie 维护，并校验 Origin/CSRF；不得接收客户端自报的用户身份来读取他人文件/订单。正式模式下 `/orders` 出现超时或 5xx 保留原请求并查询；只有服务端明确拒绝的 4xx 才解除该请求。创建订单与 requestId 查找必须共用可靠的事务/日志保证。

阿里云订单需要接入现有店主后台的订单契约，或对后台添加对应适配；当前预览不会把订单写到腾讯云。正式上线时应不发布 `admin-preview.html` / `admin-preview.js`，另行配置真实后台的登录、权限和私有文件访问。

## 检查

运行 `node customer-web/test/run.cjs`。覆盖共用价目表一致性、奇数双面、文件独立起印、彩色/份数/范围、配送阈值、上传限制、北京时间预约、联系方式、实际 PDF 解析和图片转 A4，以及预览服务资源隔离。测试生成不含个人信息的五页 PDF `test/sample-five-pages.pdf` 供浏览器体验。

浏览器检查见 `test/浏览器验证.md`。本地验证不等于阿里云、微信真机文件选择、Office 云端转换、支付或真实打印验收。

`vendor/pdf-lib.min.js` 来自本项目已有的 pdf-lib 依赖，随附原许可证。`quote.js` 是现有计价模块的浏览器副本，测试校验逐字相同；源规则更新时需同步。

## 2026-10-28 文件保存规则更新

按用户最新要求，文件自上传成功起保留 24 小时，不按打印状态延期；只清理文件内容，订单和金额数据继续保存。详见 [文件与订单数据保存规则](文件与订单数据保存规则.md)。本地已实现 IndexedDB 清理及过期访问拦截，浏览器关闭时需要重新打开才执行清理。真实阿里云数据库、备份和全天清理任务尚未部署。新增验证：`npm test --prefix customer-web/test`（首次需安装该测试目录依赖）。
