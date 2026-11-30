# 山东现货统一结算点公开小时价格

这是一份短期定时快照。它从[山东电力交易平台的信息披露页](https://pmos.sd.sgcc.com.cn/pxf-phbsd-settlement-infpubdisclosure/#/pxf-phbsd-settlement-infpubdisclosure/homePage/index)读取统一结算点小时表。每次核对日期、版次、小时、请求时间以及出处。价格单位为元/兆瓦时，运行日与小时使用北京时间。`24:00` 归入该运行日并在次日零点到达。

程序向官网的正式表与临时表查询接口发送无登录的只读 POST，按两个运行日读取。当天读取临时表，昨日优先读取正式表。昨日正式表未取得时，可读取昨日临时表。已观察到正式表的日期不回退为临时表。时点尚未到达或源表该小时缺值时，数组对应位置为 `null`。只发布这次成功核对的小时点。任何一次全部失败都保留现有 `latest.json` 原字节和取数时间。

## 文件读取

成功运行后，`main` 分支的 `latest.json` 可通过 GitHub 仓库内容接口匿名读取。

```sh
curl --fail \
  -H 'Accept: application/vnd.github.raw+json' \
  'https://api.github.com/repos/OWNER/REPO/contents/latest.json?ref=main'
```

`series` 保存各运行日的数据，每项包括 `date`、`status`（`formal` 或 `temporary`）、`fetchedAt` 和按 01:00 至 24:00 排列的 `prices`。`todayState` 和 `yesterdayState` 表示在 `checkedAt` 时各日是否取得已到时点。`formalDates` 保存已观察过正式表的近期日期，便于区分后续缺报与版本回退。

`state: available` 记录这次核对有可发布结果。读取端须在北京时间新运行日切换时、`freshUntil` 或 `expiresAt` 到达时将其标为历史快照。`freshUntil` 最迟为取数开始后 30 分钟，服务到期时提前截断。GitHub 定时执行可能延迟。接口返回 404 或读取失败时，读取端按没有新快照处理。匿名 API 有请求额度，读取端应共享缓存。

## 运行与期限

工作流使用标准 `ubuntu-latest` 运行器及 Node.js 20，每小时北京时间第 7、22、37、52 分钟核对。工作流只在非派生仓的 `main` 上更新 `latest.json`，串行运行，使用 GitHub 自动签发的仓内令牌。

`FEED_START_AT` 默认取专用仓库的创建时间。`FEED_END_AT` 默认是 `2026-12-08T04:00:00Z`。可用同名仓库变量提供明确的含时区 ISO 8601 时间。采集截止时间取设定结束时间与开始后七天的较早值。超过截止时间的触发会跳过官源请求并停用工作流。已经发布的归档保留原时间戳。

已识别的网络故障或没有已到小时的数据会在运行摘要记为 `unavailable`，保留 `latest.json` 和原取数时间。HTTP 拒绝、响应格式变化和测试失败会使工作流报错。只有成功取得可发布的新快照时才会更新数据。

本机验证只需要 Node.js 20，且会执行只读官源查询。

```sh
node --test feed.test.cjs
node feed.cjs --probe
```

`--probe` 将结果写入未跟踪的 `latest.local.json`。官方公开价包含临时版与正式版，后续可能修订。应用如有独立合同结算价，使用其合同计费口径。
