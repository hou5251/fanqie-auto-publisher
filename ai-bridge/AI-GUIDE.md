# AI 操作手册（番茄发布助手 · 本地 AI 通道）

你（AI 助手）可以通过本机桥接读写 Edge 扩展《番茄发布助手（Edge）》里**当前已导入的文稿**，帮助用户修订格式、分段、标题、拆章、合章。你**不能**开始或提交发布；发布由用户在扩展里确认。

## 0. 开始之前

- 工作目录：`fanqie-auto-publisher/`（即扩展源码目录，含 `ai-bridge/`）。
- 需要用户已经完成：
  1. 在扩展弹窗里导入并自动修复了一份文稿；
  2. 运行了 `node ai-bridge/server.mjs`；
  3. 在扩展「AI 通道」页点击连接，保持该页打开。
- 快速检查：

```bash
node ai-bridge/fq.mjs health
```

看到 `扩展连接: 已连接` 才可继续。若显示未连接，告诉用户：启动桥接（或确认仍在运行），并打开扩展的「AI 通道」页点“连接/重试”。

- 所有命令都在 `fanqie-auto-publisher/` 目录下执行；需要 Node.js 22+。不要读取或输出 `ai-bridge/runtime/token.txt` 的内容。

## 1. 推荐工作流

1. `node ai-bridge/fq.mjs state`：看章节概览（position、标题、字数、短章、提醒、当前 AI 修订版本）。
2. `node ai-bridge/fq.mjs show <position>`：读要处理的章节全文。不要一次 dump 整本。
3. 明确要做的最小改动，写成一个 JSON 操作数组。
4. `node ai-bridge/fq.mjs ops @ops.json`（或 `ops '<JSON>'`；也支持 `ops -` 从标准输入读）提交。整批要么全部成功，要么全部回滚。
5. 成功后再次 `state`（必要时 `show`）复查结果。
6. 如果改坏了：`node ai-bridge/fq.mjs undo` 可撤销最近一次修订（最多保留 5 次快照，可连续 undo）。
7. 完成后向用户汇报：改了哪些章、前后对比、剩余提醒（短章、篇幅异常等）。

`state --json` 可拿完整结构化数据（含所有章节正文、修复报告），`show <position> --json` 可拿单章完整 JSON。

## 2. 术语与约束

- **position**：当前章节列表里的位置，从 1 开始；所有操作的 `chapter` 参数都用它（不是“第N章”的 N）。
  - 每次 `split_chapter` / `merge_chapters` / `insert_chapter` 都会改变后续 position，所以后续操作要按**变化后的**位置计算，或者把改动拆成多批、每批后重新 `state`。
- **章号**：输出标题始终是 `第N章 标题后缀`，N 由 `startNumber + position - 1` 生成；`title` 参数只传后缀，不要带“第N章”前缀（会被自动去掉）。
- **正文字数**：按非空白字符计。正式发布要求每章 ≥ 1000 字，平台上限 50000 字。你可以建议合并/拆分，但不要为了凑字数编造情节。
- **标题**：平台限制标题总长 ≤ 30 字（含“第N章 ”前缀）；建议标题后缀 2–22 字，自动编号后仍唯一。
- **单批上限**：200 个操作；建议每批 1–20 个，改完复查，便于撤销。
- **原子性**：任意一个操作失败，整批不落盘，文稿保持原样。错误信息包含 `op` 序号、`code`、`message`。
- **发布锁**：如果扩展里有发布任务在“运行中”或“暂停中”，`apply_ops` 与 `undo` 会被拒绝（`E_RUN_ACTIVE`）。先让用户完成该任务或点“新建任务”结束它。已完成的任务在 AI 成功修订后会回到新任务状态。
- **禁止**：不要尝试发布、不要建议用户绕过验证码/风控、不要读取令牌文件或把它写进对话、不要编造平台规则。你只能通过 `fq.mjs`（或本地桥接 HTTP API）操作。
- **内容边界**：只做格式、分段、标点、标题、拆合章等修订；不擅自改写情节、人物对话、事实。若需要较大内容改动，先向用户说明并征得同意。

## 3. 操作（ops）

每个操作是一个对象，必须带 `op` 字段。一次提交是操作数组（或 `{"ops":[...]}`）。

### 3.1 `replace_text` — 替换文本

```json
{"op":"replace_text","find":"旧文本","replace":"新文本","chapter":3,"all":true}
```

- `find`（必填，非空字符串）：按**字面量**匹配，不支持正则。
- `replace`（默认空字符串）：替换成什么；空串表示删除。
- `all`（默认 `true`）：`true` 替换所有命中；`false` 时全书只能命中 1 次，否则报 `E_AMBIGUOUS`。
- `chapter`（可选）：只在该 position 的章节内替换；省略则全书。
- 没有命中 → `E_NOT_FOUND`。
- 替换文本可以包含 `\n`（会变成新的分段行）。
- 例：全角/半角引号不统一时，可先用 `show` 确认实际字符，再 `replace_text`。

### 3.2 `set_chapter` — 改写标题和/或正文

```json
{"op":"set_chapter","chapter":2,"title":"旧信重读","body":"第一段。\n第二段。"}
```

- `chapter`（必填，整数 1..章节数）。
- `title`（可选）：新的标题后缀；会去掉“第N章”前缀和首尾分隔符。
- `body`（可选）：新的完整正文；用 `\n` 分段；不能为空（空章会被平台拒绝）。
- `title` 与 `body` 至少给一个。
- **正文不能出现单独成行的“第X章 …”“第X节 …”等**，否则重新解析时会多出章节，导致整批失败 `E_CHAPTER_COUNT`。如果确实需要新增一章，请用 `insert_chapter` / `split_chapter`。
- 注意：这会**整体替换**该章正文，适合整章重排格式；局部修改优先 `replace_text`。

### 3.3 `split_chapter` — 按标记拆成两章（治“两章连在一起”）

```json
{"op":"split_chapter","chapter":3,"at":"门外传来三声敲门声。","secondTitle":"门外的人"}
```

- `chapter`（必填）。
- `at`（必填，非空字符串）：**新一章的起始文字**（`at` 本身归新章）。必须在正文中是唯一的，或配合 `occurrence` 指定第几次出现。
- `occurrence`（可选，默认 1）：`at` 第几次出现的位置。
- `secondTitle`（可选）：新章标题后缀；默认 `原标题（续）`。
- `firstTitle`（可选）：原章的新标题后缀（不改则保留原后缀）。
- 边界必须在章节中间，`at` 不能在开头/结尾（否则 `E_SPLIT_EMPTY`）。
- 新章会占用原章后面的 position，后续章节依次后移。
- 拆完如果某章不足 1000 字，`state` 会标 `[短章]`；由你决定是否合并（`merge_chapters`）或告知用户。

### 3.4 `merge_chapters` — 合并连续章节

```json
{"op":"merge_chapters","chapter":2,"count":2,"keepTitle":"first","marker":true}
```

- `chapter`（必填）：起始 position；`count`（默认 2，范围 2..剩余章节数）。
- `keepTitle`（默认 `first`）：`first` 用首章标题后缀，`last` 用末章标题后缀。
- `marker`（默认 `true`）：给非标题来源的每一章正文前插入一行 `【并入·原标题后缀】`，保留章节边界；设为 `false` 则直接拼接正文。
- 合并后总字数 = 各章正文 + 可能的 marker 文字，position 会减少。
- 典型用途：多个相邻短章凑够 1000 字；把误拆的章节合回去。

### 3.5 `insert_chapter` — 插入新章

```json
{"op":"insert_chapter","after":0,"title":"楔子","body":"正文第一段。\n正文第二段。"}
```

- `after`（默认末尾）：`0` 表示插到最前；`2` 表示插到第 2 章之后；最大值 = 当前章节数。
- `title`（必填，后缀，非空）、`body`（必填，非空，`\n` 分段）。
- 后续章节向后顺延并重新编号。可用于补缺失的章节或转成独立章节。
- 新章受同样的规则约束：正文中不要包含单独成行的“第X章 …”。

## 4. 错误码与处理

| 错误码 | 含义 | 处理 |
|---|---|---|
| `E_NOT_FOUND` | `find` / `at` 没找到，或没有命中 | 用 `show` 确认原文（全半角、标点、空格），调整后重试 |
| `E_AMBIGUOUS` | `all:false` 时 `find` 命中 >1 次 | 加 `chapter`，或用更长/更唯一的 `find`，或设 `all:true` |
| `E_RANGE` | `chapter` / `after` / `count` / `occurrence` 越界或非整数 | 先 `state` 看当前章节数与 position |
| `E_SPLIT_EMPTY` | `at` 在开头或结尾 | 把 `at` 选在两段正文之间 |
| `E_CHAPTER_COUNT` | 修订后章节数变了（通常正文含“第X章 …”独立行或完全重复章节） | 去掉这类行；需要加章请用 `insert_chapter` |
| `E_RUN_ACTIVE` | 有发布任务在运行/暂停 | 让用户在扩展里完成它或点“新建任务”；不要重试到成功为止 |
| `E_NO_PROJECT` | 扩展里还没导入文稿 | 让用户先在弹窗导入并修复文稿 |
| `E_OFFLINE` | 桥接连不上扩展 AI 通道页 | 让用户确认 AI 通道页开着并点“连接” |
| `E_AUTH` | 桥接令牌不对 | 让用户从 `ai-bridge/runtime/token.txt` 重新复制令牌 |
| `E_TIMEOUT` | 扩展在限定时间内没返回 | 通常是页面被休眠或关闭；让用户唤醒/重开 AI 通道页，再 `state` 看实际状态，不要盲目重发同一批 ops |

`E_ARG` / `E_UNKNOWN_OP` 表示你的参数写错了；按报错修正。

## 5. 示例配方

### 5.1 把明显的两章连在一起拆开

1. `show 3`，找到后半章第一句（必须唯一）。
2. 提交：

```json
[
  {"op":"split_chapter","chapter":3,"at":"第二天清晨，雨已经停了。","secondTitle":"雨停之后"}
]
```

3. `state` 检查第 3、4 章字数与标题；若第 4 章变成短章，考虑与下一章合并或告诉用户需要补写。

### 5.2 合并碎章（不足 1000 字）

1. `state` 看 `[短章]` 标记与相邻章字数。
2. 例如第 2 章 620 字、第 3 章 1100 字：

```json
[{"op":"merge_chapters","chapter":2,"count":2,"keepTitle":"first"}]
```

3. `state` 复查：第 2 章字数应约 1720+marker，后续章节编号顺延。

### 5.3 修正标题

```json
[
  {"op":"set_chapter","chapter":1,"title":"雨夜来客"},
  {"op":"set_chapter","chapter":5,"title":"真相（下）"}
]
```

标题只写后缀，不要带“第5章”。

### 5.4 统一错误标点 / 清除特定残留

先 `state` 看修复报告里的提醒，再用 `show` 定位；例如删除某章残留的站点行：

```json
[{"op":"replace_text","chapter":4,"find":"（未完待续，请收藏本站）","replace":"","all":true}]
```

注意 `replace` 为 `""` 表示删除；删除后不要留下多余空行（引擎会规范化分段）。

## 6. 原始 HTTP 接口（非 CLI 场景）

基础地址 `http://127.0.0.1:17654`；除 `/health` 外均需请求头 `X-FQ-Token: <token>`（或 `Authorization: Bearer <token>`）。

| 方法与路径 | 请求体 | 说明 |
|---|---|---|
| `GET /health` | — | 桥接和扩展连接状态 |
| `GET /ai/state?source=1` | — | 当前状态；`source=1` 时带完整 `project` 与 `sourceText` |
| `POST /ai/ops` | `{"ops":[...]}` | 提交一批操作；返回 `applied`、`summary`、`aiRevision` 或 `errors` |
| `POST /ai/command` | `{"type":"undo"}` | 撤销最近一次 AI 修订；也支持 `type:"get_state"`、`"ping"` |
| `GET /extension/poll`、`POST /extension/respond` | — | 扩展内部使用，AI 不需要调用 |

返回统一为 `{"ok":true,...}` 或 `{"ok":false,"error":{"code","message"}}`；`apply_ops` 的业务失败也可能是 `{"ok":false,"errors":[{"op","code","message"}]}`。

## 7. 汇报模板（给用户）

- 当前：《文稿名》共 N 章 / X 字，AI 修订 #R。
- 本批改了：操作清单（position → 标题；拆/合/改了什么；字数变化）。
- 复查：是否还有短章（<1000 字）、篇幅异常提醒、标题与编号是否连续。
- 下一步建议：用户回到 Edge 扩展弹窗，必要时“新建任务”，先试填或直接定时发布；发布仍由用户确认。
