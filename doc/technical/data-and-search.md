# 资料保留原件与版本，检索只返回可证明的来源和覆盖范围

当前资料层将**本体、原件对象、修订、解析文本、索引和生成来源分开保存**。这让解析失败、版本冲突和索引未完成可以明确表达，而不是把“上传成功”解释为“已理解全部内容”。本页是资料、检索与成果数据合同的权威说明；授权与执行分别见[安全](security-and-credentials.md)和[Agent](agent-runtime.md)。

- **原件是事实来源**：解析文本用于查找，不替代原件或可编辑源文本。
- **revision 是一致性边界**：更新和恢复必须匹配当前版本，不静默覆盖。
- **检索附带来源与分母**：命中不是全库覆盖，旧版本不能被最新文本替换。
- **成果是一种新资料**：预览、保存和生成来源有各自持久记录。

## 三类资料共享列表，但不能共享所有写入语义

```ts
// 精简视图；完整 schema/type 以 packages/core/src 为准。
type MaterialKind = 'note' | 'file' | 'asset';

type Note = {
  id: string;
  document: DocumentNode; // 受约束的文档 JSON，不是任意 HTML
  revision: number;
  folderId: string | null;
  starred: boolean;
  deletedAt: string | null;
};

type LibraryFile = {
  id: string;
  name: string;
  mime: string;
  size: number;
  revision: number;
  text: string | null; // 解析文本，可能与原始 UTF-8 source 不同
  extraction: 'ready' | 'unavailable';
  extractionReason?: string | null;
  folderId: string | null;
};

type FileProvenance = {
  requestId: string;
  runId?: string;
  messageId?: string;
  sources: { kind: 'note' | 'file'; id: string; revision: number }[];
  parentFileId?: string;
};
```

笔记使用 `notes/note_versions`；导入与生成文件使用 `library_files/library_file_versions`；附件使用 `assets` 和笔记中的私有引用。文件的 `object_key` 指向应用数据目录中的不可变原件对象，不是调用方可指定的宿主路径。

统一列表的 `asset` 位置由引用它的笔记推导，可以同时有多个位置；附件 revision 为 null，不能当作可独立编辑、移动和版本恢复的普通文件。列表支持类型、目录、回收站、收藏、时间范围、排序与 offset 分页。

**依据**：`packages/core/src/index.ts:1–142`、`packages/core/src/library.ts:3–37`、`packages/core/src/materials.ts:1–22`；`apps/api/src/store.ts:6–18`、`apps/api/src/library.ts:32–60`、`apps/api/src/materials.ts:20–75`。

## 文档 JSON 与私有媒体引用在入库前验证

文档 schema 限制节点类型、深度、节点数量、文本/属性总量、链接协议、媒体 URL 和表格几何。图片/音频引用必须指向私有 asset ID；`NotesStore` 再检查该媒体属于当前身份并符合引用节点类型。

资料搜索使用 canonical text，而不是序列化 JSON 全文。表格行的文本转换包含单元格分隔；索引和定位应使用同一版本的转换结果，不自行拼接另一种正文。

**依据**：`packages/core/src/index.ts:20–115,129–146`、`apps/api/src/store.ts:48–74`、`apps/api/src/library.ts:49–58`。

## 内容更新创建新对象，恢复旧内容也创建新 revision

| 操作 | 提交合同 | 保留/拒绝行为 |
| --- | --- | --- |
| 保存笔记 | 所有权、文档验证、baseRevision、事务写正文和版本 | revision 变化返回冲突，不覆盖当前正文 |
| 上传文件替换 | 锁当前文件、保存当前快照、写新 object、更新 revision、保存新快照 | 原对象保留给旧版本，失败清理本次新对象 |
| 编辑文本文件 | 格式、有效 UTF-8、大小、baseRevision 与未回收状态 | HTML source 不用提取后的正文替换 |
| 恢复文件版本 | 读取指定快照，使用其内容/对象，增加当前 revision | 不把当前 revision 倒退成旧数字 |
| 回收/恢复 | 文件更新校验 baseRevision；保留可恢复对象 | 永久删除需已在回收站 |
| 永久删除文件 | SQL 删除元数据后清理当前和已保存历史对象 | 不承诺恢复已永久删除的资料 |

可编辑文本必须满足 `canEditLibraryText` 的扩展名、MIME 和 ≤1 MB 条件，同时 source 能严格解码 UTF-8、无 NUL。文件版本数有 100 个硬上限，达到后拒绝继续正文编辑、原件替换与旧版恢复，返回 `FILE_VERSION_LIMIT`；不会自动淘汰旧版本，应另存为新资料。版本读取会对当前文件补快照；不能据此承诺每次元数据变化都已被提前存成历史正文。

**依据**：`apps/api/src/store.ts:81–126,152–161`、`packages/core/src/library.ts:28–31`、`apps/api/src/library.ts:138–193,322–358,415–454`。

### HTTP 混合整理与 Agent 批量工具不是同一种原子性

`POST /api/materials/batch` 最多 100 个 note/file，每项独立事务，逐项返回 succeeded/failed；同批部分成功不会回滚全部。Agent 的 `batch_notes` 最多 20 个笔记，按 ID 锁定并在单个工具事务中执行，返回 atomic=true；任一失败使该次工具 mutation 回滚。不能把两者统一描述成“批量都原子”或“批量都部分成功”。

HTTP 混合整理对目标目录做同名资料检查；不能据此承诺所有 Agent 创建/改名路径都有同样的名称冲突策略。

**依据**：`apps/api/src/file-organization.ts:26–58`、`apps/api/src/workspace-mutations.ts:44–88`。

## 上传状态与提取结果分开，重放必须匹配同一字节

| 阶段 | 身份与一致性检查 | 可观察结果 |
| --- | --- | --- |
| 直接上传认领 | user/request 唯一键、owner token、120 秒租约、fingerprint | receiving、processing、completed、failed；过期进行态可显示 unknown |
| 分片会话创建 | 固定 manifest：requestId、名称、MIME、size、SHA256 | session ID、每片大小、已接收 parts、过期时间 |
| 分片写入 | index、期望大小、base64 正规编码与片 SHA256 | 相同片重放可接受，不同字节拒绝 |
| 合并完成 | 连续片序号、片数、逐片 hash、总大小与整件 hash | 同请求已完成返回原文件，不重复创建 |
| 取消 | 持久状态与 owner token 撤销 | 已完成文件保留；取消不是删除成功成果 |
| 重新提取 | 当前 revision、独立 extraction job、token 与租约 | completed 或 failed/reason，旧结果不能覆盖新 revision |

分片每片 1 MB、原件最多 128 MB、会话有效期 24 小时；正文提取另受 20 MB 上限约束。两者不是同一个限制。持久分片存于数据库；可续传不意味着完整浏览器重载自动保留所有客户端发送状态。

重新提取成功且正文表示变化时生成新 revision 和前后快照；重新提取失败不会抹掉此前 ready 的可读表示，但 job 仍可报告 failed/reason。两种情况都不能原地改写已被引用的旧文本，索引按当前表示重新处理。

**依据**：`apps/api/src/library-processing.ts:14–24,29–72,84–146,160–233`、`apps/api/src/library.ts:112–115`。

## 解析只提取受支持正文，不执行文件或自动识别媒体

| 输入 | 当前处理 | 明确限制 |
| --- | --- | --- |
| UTF-8 文本及支持代码/数据扩展名 | 严格 UTF-8 解码，拒绝 NUL | 不能把二进制字节当作文本 |
| HTML | 去除非正文元素并转换实体 | 解析文本不是可编辑原始 source |
| PDF | PDF.js 提取文本 | 最多 500 页；无文本扫描件需要其他 OCR 链路 |
| DOCX | Mammoth 提取 raw text | 不承诺原版式往返编辑 |
| XLSX | ExcelJS 提取表格文本 | 不执行公式、宏或附件内容 |
| PPTX | 受限 ZIP/XML 读取幻灯片正文 | 不执行脚本或外部关系 |
| 图片、音频及不支持格式 | 保留原件，可显示 unavailable | 元数据和原件存在不证明已识别其内容 |

解析 worker 并发 2、最长 10 秒、限制内存；ZIP 最多 1,000 条目、单条 8 MB、展开总量 40 MB，正文最多 100 万字符。限制危险路径、链接、加密条目、外部实体和网络访问。这是应用层防护，不应表述为任意恶意解析器代码的操作系统隔离保证。

**依据**：`apps/api/src/library.ts:112–133`、`apps/api/src/document-extraction.ts:16–41`、`apps/api/src/document-extraction-worker.mjs:11–83,92–170`。

## 关键词与语义检索各自返回真实能力，不互相冒充

| 维度 | 关键词 | 离线语义 |
| --- | --- | --- |
| 匹配方式 | SQL 对标题、可见正文做字符串匹配 | 固定本地模型 embedding 与 cosine similarity |
| 数据来源 | 当前身份的笔记、解析文件；统一列表另聚合附件元数据 | 当前有效 revision 的笔记与 extraction=ready 文件 |
| 返回 | 片段、来源/版本、位置、分页 | score、片段、来源/版本、offset、索引覆盖 |
| 不可用 | 无匹配不代表原件不存在 | 模型缺失明确错误，不静默改关键词 |
| 范围 | 类型、目录、时间和回收站按具体端点支持 | 类型、目录、时间，能力调用还可传 allowedSources |

语义模型身份、资源 hash 和许可 manifest 固定；模型向量为 384 维，先归一化再计算点积。索引采用 `semantic_sources/semantic_chunks`，按用户、来源类型、来源 ID、模型和 revision 隔离。陈旧 revision、回收或删除来源会从当前索引移除。

每用户每模型最多 10,000 chunks；单批最多 20 来源、每来源最多 16 chunks，长来源通过 indexedThrough 继续处理。候选上限也为 10,000；返回 `partial/ready`、indexedSources、pendingSources、eligibleSources、unavailableFiles、limited、candidateTruncated 和 coverage。分母与受支持来源相关，不等于所有原件都具有可检索正文。

**依据**：`apps/api/src/materials.ts:6–17,54–75`、`apps/api/src/workspace-service.ts:279–288`、`apps/api/src/semantic-search.ts:12–46,57–64,159–219,285–305`。

## 来源定位坚持指定 revision，缺失时不替换成最新正文

`GET /api/workspace/sources/:kind/:id` 读取指定 revision 的笔记版本或文件版本，返回有界 canonical text 与 offset。该来源必须属于当前身份且未回收；版本没有 text 时要求下载原件，不伪造可定位文本。

统一资料命中位置使用 UTF-16 offsets；SQL 会处理非 BMP 字符的长度差异。语义 chunk 也保存 canonical source offset。消费者不能把片段 offset 应用到另一版本或另一种 source representation。

**依据**：`packages/core/src/materials.ts:15–18`、`apps/api/src/materials.ts:54–59`、`apps/api/src/workspace-service.ts:266–277`、`apps/api/src/semantic-search.ts:66–87,203–219`。

## 生成成果先区分预览与保存，再记录来源

生成脚本能力与资源限制见[Agent 的受限脚本](agent-runtime.md#受限脚本只能计算数据不能成为宿主执行器)。这里仅规定成果存储：

- **预览**：`library_generated_previews` 固定 fingerprint，完整内容保留 7 天；每用户最多 100 个有效请求。摘要截断不等于完整内容丢失，完整预览端点可读取或下载。
- **保存**：`library_generated_receipts` 按 user/request 幂等；同请求不同内容拒绝，已保存返回同组文件。新文件写入 library、初始版本和 provenance。
- **来源**：`library_read_sources` 记录工具返回来源及上下文中的 note/file revision；最终 provenance 合并去重，最多 100 项，可附 run/message/parentFileId。
- **衍生**：parentFileId 是受验证的父成果关系，不代表已阅读或复制父文件的全部内容。

实际回执中的 `saved/source/revision` 才证明已保存；文件名或模型的文字陈述不是存储证据。保存后文件沿用普通 library 生命周期。

**依据**：`apps/api/src/generated-files.ts:13–40,43–68,70–140`、`apps/api/src/conversation-routes.ts:32–54`。

## 资料导出与完整业务迁移是两种不同合同

| 输出 | 包含什么 | 不应声称什么 |
| --- | --- | --- |
| 原件下载 | 当前或指定已保存版本的原件字节 | 不是可重建全部业务空间的备份 |
| DOCX/PDF | 当前 revision 的可读文本，经独立导出 worker 转换 | 不保真还原任意富文档、原文件或版式 |
| 资料快照 bundle | 目录、当前笔记、引用附件、当前文件，含原件 hash | 不包含完整会话、个人记忆、所有修订和任务历史 |
| 业务数据库/空间迁移 | 按对应维护格式备份数据库及引用资源 | 不与资料 bundle 混用，不覆盖已有目标 |

DOCX/PDF 导出正文最多 1 MB、并发 2、30 秒截止，并校验当前 revision 与解析状态；输出最多 16 MB，PDF 最多 256 页并校验字体资源 hash。资料 bundle 使用 repeatable-read，缺失引用附件拒绝导出；条目、正文、原件总量均有限制。迁移边界见[安全与凭据](security-and-credentials.md#业务数据迁移不携带凭据也不覆盖已有空间)。

**依据**：`apps/api/src/library-export.ts:7–26`、`apps/api/src/library-export-worker.mjs:14–25`、`apps/api/src/library.ts:386–395,456–485`、`packages/core/src/library.ts:33–37`。

## 失败处理应保留原件与当前版本，并让调用方选择下一步

| 失败 | 当前/调用方应核查 | 不允许的替代结论 |
| --- | --- | --- |
| 上传响应丢失 | 查询 request/session 持久状态，再重放相同输入 | 超时就认为没有保存 |
| extraction unavailable/failed | 原件、reason、是否可重新提取 | 空文本等于无内容 |
| REVISION_CONFLICT | 重新读取当前版本，重新编辑/生成提案 | 用旧 baseRevision 强行覆盖 |
| 索引 partial/limited | 覆盖分母、待索引、候选截断和资源上限 | 无命中证明全库没有相关资料 |
| 来源版本缺失 | 历史是否保存、来源是否回收、下载原件 | 自动用最新 revision 定位旧引用 |
| GENERATED_CONFLICT | 原请求的已保存回执与新内容是否不同 | 覆盖同请求的旧成果 |
| 原件清理失败 | SQL 与对象引用状态 | 数据库事务等于文件系统事务 |

验收关注点包括版本与 source 差异、非 BMP 定位、旧解析结果 fencing、分片重放与取消、索引覆盖、生成幂等与导出真实字节；对应测试路径见[API 与扩展](api-and-extension.md#维护目录与验证映射是可执行的交付入口)。
