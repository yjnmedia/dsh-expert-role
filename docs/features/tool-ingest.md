# 工具：expert_ingest

- **能干什么**：把一份资料搬进某个专家：读标题与首段、写进索引与清单，原位置不再保留。
- **怎么到**：用户说「把这个整理进资料库」时调用。`expert` 可以不说：插件按正文判断归哪位专家；判不出时它不猜、也不自建专家，而是回一段授权请求（最像的两位 + 建议新建的 id/标题/范围），把这段交给用户等同意。
- **谁决定归哪类**：插件先判（`lib/classify.js`），模型可改但要写 `override` 说明；判定与是否覆盖都记进调用记录。**建不建新专家只由用户说**：`expert_create` 认用户原话（`lib/create-gate.js`，30 分钟有效），模型替他答应不算。
- **怎么验**：`node --test test/ingest.test.js`；入库后跑 `node scripts/expertctl.mjs doctor`，登记应当齐全。
- **已知坑**：入库 = 文件 + `references/index.md` + `manifest.json` 三处都要写；只写一处检索不到，`docs-registration` 测试会红。
