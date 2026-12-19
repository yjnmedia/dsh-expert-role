# 工具：lookup_expert_knowledge

- **能干什么**：按问题检索全库资料，返回 3–5 份 + 路径 + 「库内命中度 NN/100（测试）」。这个分只说明「库里有几成对口的资料」，与联网调研质量、回答对错无关。
- **低分怎么处理**：≤80 分时不返回正文，只给候选标题与路径，并让模型先问用户要不要读；没有「同意后解锁」的旁路。低于 60 分整段标 `missing`，明确说库里没有对口资料。
- **怎么到**：模型在需要查资料时调用；等价命令 `node scripts/expertctl.mjs search "问题"`。
- **怎么验**：`node scripts/expertctl.mjs search "阅读器 正文行高怎么定"`，看第一条是不是 reader 的字号行高表。
- **已知坑**：检索数据源是 manifest 的 `titles/summaries/queries` 与文件内容，**只在 index.md 登记搜不到**。
