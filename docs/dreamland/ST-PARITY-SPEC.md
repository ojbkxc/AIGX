# SillyTavern 角色卡规格逆向 · 与 AIGX 心动梦境对齐

> **性质**：只读逆向，不改任何产品代码。
> **ST 源码快照**：`E:\github\SillyTavern-release\SillyTavern-release`，`package.json` version = **1.19.1**。
> **AIGX 现状快照**：`frontend/src/lib/dreamland.ts`、`frontend/src/pages/Dreamland.tsx`、
> `frontend/src/pages/Chat.tsx`、`frontend/src/api/endpoints/dreamland.ts`、`src/dreamland/mod.rs`。
> **行号**基于上述快照，后续代码变动后需复核。
> **读者**：dl-architect（蓝图）、dl-core（前端）、dl-rust（后端 schema）、dl-verifier。

---

## 0. 一句话结论

SillyTavern 的「角色卡」是**两层**：① 一张 PNG 里塞两段 base64 JSON（`tEXt` chunk：`chara`=v2、`ccv3`=v3），
② JSON 内部是 v2/v3 spec 的 `{spec, spec_version, data{...}}`。
AIGX 目前只认 JSON 形态的 v2 子集，**没有 PNG 读写**，且导出时用固定 `extensions` 覆盖导致**丢字段**。

六项核心结论：

| # | 主题 | 关键结论 |
|---|---|---|
| 1 | PNG 卡 | 卡数据在 **`tEXt`** chunk（不是 iTXt/zTXt）；`keyword\0value`，value = UTF-8 JSON 的 **标准 base64**（带 `=` padding）；**ccv3 优先于 chara**。纯浏览器可用「遍历 chunk + 自写 CRC32」实现，无需重型库。 |
| 2 | v3 spec | v3 是 v2 超集：`spec=chara_card_v3`、`spec_version=3.0`；新增 `group_only_greetings`(必填数组)、`nickname`、`creator_notes_multilingual`、`source`、`creation_date`、`modification_date`、`assets`；`character_book` 的 entry 增 `use_regex`(必填)、`constant` 必实现。ST 自己写 ccv3 时**只改 spec 字段、不补 v3 必填项**（其 validator 对 v3 只要求 `data` 是对象，极宽松）。 |
| 3 | 字段保真 | AIGX 丢：`creator_notes`、`creator`、`character_version`、`post_history_instructions`(硬编码 `''`)、`extensions` 全量（导出被固定 `{tagline,avatar}` 覆盖）、`extensions.{talkativeness,fav,world,depth_prompt,regex_scripts}`、v3 全部新字段。 |
| 4 | depth_prompt | `extensions.depth_prompt = {prompt, depth, role}`；`depth` 默认 **4**（距对话末尾的消息条数，0=最后一条之后），`role` 三态 `system/user/assistant`（默认 system）；以 **IN_CHAT** 方式插入历史，不在 system prompt 里。 |
| 5 | 群聊 | `talkativeness` 0–1（默认 0.5，slider step 0.05）只在 **NATURAL** 激活策略用：`random() <= talkativeness` 才激活；0 永不被 roll 中。`group_only_greetings` 是 **v3 规范字段，ST 自身源码未消费**（群聊开场只取 `first_mes`+`alternate_greetings`）。 |
| 6 | Personas | `power_user.personas[avatarId]=name` + `power_user.persona_descriptions[avatarId]={description,position,depth,role,lorebook,title,connections[]}`；`position` 5+1 档（IN_PROMPT/TOP_AN/BOTTOM_AN/AT_DEPTH/NONE + 废弃 AFTER_CHAR）；`connections` 让某角色/群聊自动选中该人设。 |

---

## 1. PNG 卡格式（字节级）

### 1.1 PNG 容器与 chunk 结构

PNG 文件 = 8 字节签名 + 若干 chunk + `IEND`：

```
89 50 4E 47 0D 0A 1A 0A                     ← 8 字节固定签名
[ chunk ]*                                   ← 至少 IHDR ... IEND
```

每个 chunk 的结构（全部大端 big-endian）：

| 字段 | 长度 | 说明 |
|---|---|---|
| `length` | 4 字节 uint32 | **data 段**字节数（不含 type、不含 CRC） |
| `type` | 4 字节 ASCII | 如 `IHDR`/`IDAT`/`tEXt`/`IEND` |
| `data` | `length` 字节 | 载荷 |
| `crc` | 4 字节 uint32 | **CRC32 over (type + data)**（不含 length） |

ST 的写码 `src/png/encode.js:9-68` 逐字节复现了上述布局；CRC 计算见 `:58`：
`crc32(data, crc32(new Uint8Array(nameChars)))` —— 即先喂 4 字节 type、再喂 data，标准 PNG CRC。

> ⚠️ **读取时不一定要校验 CRC**：ST 的 `png-chunks-extract` 会校验（`IEND` 除外），但纯浏览器实现可跳过校验以简化（坏 CRC 极少见，且我们要改写 tEXt 时本来就重算）。若要写回，新 chunk 的 CRC **必须**正确，否则多数看图软件报警。

### 1.2 tEXt chunk 的 keyword/value 编码

ST 只认 **`tEXt`**（`src/character-card-parser.js:17,57`），**不认** `zTXt`（压缩）/`iTXt`（UTF-8）。

`tEXt` 的 data 布局（`png-chunk-text` 的 encode/decode）：

```
keyword (Latin-1, 1..79 字节, 不得含 0x00)
0x00                                     ← 单个 NUL 分隔符
text (Latin-1, 不得含 0x00)
```

- **keyword**：`chara` 或 `ccv3`（ST 读时 `toLowerCase()` 比较，大小写不敏感；写时用小写）。
- **text**：卡 JSON 的 **base64 字符串**。base64 是纯 ASCII，故 Latin-1 限制天然满足。
- keyword 长度上限 **79**（`encode.js` 里 `< 80` 才通过）。

**base64 规则**（`character-card-parser.js:28,38,67,73`）：

- 写：`Buffer.from(data, 'utf8').toString('base64')` → **标准 base64**（字母表 `A-Za-z0-9+/`，带 `=` padding），**不是** base64url。
- 读：`Buffer.from(text, 'base64').toString('utf8')`。
- 即「JSON 字符串 → UTF-8 字节 → 标准 base64 → 放进 tEXt text」。

### 1.3 v2 vs v3 优先级（读写不对称）

**读（`read`，`character-card-parser.js:54-78`）**：

```
1. 取所有 tEXt chunk，decode 成 {keyword, text}
2. 找 keyword.toLowerCase() === 'ccv3' → 有则返回它的 base64 解码结果（v3 优先）
3. 否则找 'chara' → 返回（v2）
4. 都没有 → throw 'No PNG metadata.'
```

**写（`write`，`character-card-parser.js:15-46`）**：

```
1. 抽出全部 chunk
2. 删除所有 keyword 为 chara 或 ccv3 的 tEXt（避免重复/陈旧）
3. 把入参 data 原样 base64 → 写一条 tEXt keyword='chara'
4. 尝试：JSON.parse(data) → 设 spec='chara_card_v3'、spec_version='3.0' →
   JSON.stringify → base64 → 写一条 tEXt keyword='ccv3'（失败静默忽略）
5. 在 IEND 之前插入这两条，重新编码整个 PNG
```

> 🔴 **关键坑**：ST 自动生成的 `ccv3` 只是「把 v2 的 data 套进 v3 外壳」——**不补** v3 必填的
> `group_only_greetings` 等字段。所以 ST 产出的 ccv3 在严格 v3 校验下**不合规**，但 ST 自己的
> `TavernCardValidator.validateV3`（`src/validator/TavernCardValidator.js:82-86,159-168`）只要求
> `spec='chara_card_v3'`、`spec_version` 在 `[3.0,4.0)`、`data` 是对象，所以照收。
> **AIGX 若写 ccv3，应补齐 v3 必填项**（见 §2）。

### 1.4 纯浏览器 JS 解析/写入方案（不引重型库）

只需三件小事：**遍历 chunk**、**CRC32**、**base64/UTF-8 互转**。三者浏览器原生都有（base64 用
`atob/btoa`，UTF-8 用 `TextEncoder/TextDecoder`），CRC32 自写约 15 行表驱动即可（**无需 pako/fflate**，
因为 `tEXt` 不压缩）。

#### 读：PNG → JSON

```ts
// 输入：File / ArrayBuffer / Uint8Array
function readCardFromPng(buf: Uint8Array): string {
  const SIG = [0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a];
  for (let i = 0; i < 8; i++) if (buf[i] !== SIG[i]) throw new Error('not a PNG');

  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const decoder = new TextDecoder('latin1'); // tEXt 的 keyword/text 都是 Latin-1
  let off = 8;
  let ccv3: string | null = null;
  let chara: string | null = null;

  while (off + 8 <= buf.length) {
    const len = view.getUint32(off, false);      // 大端
    const type = decoder.decode(buf.subarray(off + 4, off + 8));
    const data = buf.subarray(off + 8, off + 8 + len);
    off += 12 + len;                              // 4 len + 4 type + data + 4 crc

    if (type === 'tEXt') {
      const nul = data.indexOf(0);
      if (nul < 0) continue;
      const keyword = decoder.decode(data.subarray(0, nul)).toLowerCase();
      const text = decoder.decode(data.subarray(nul + 1)); // base64 ASCII
      if (keyword === 'ccv3') ccv3 = text;
      else if (keyword === 'chara') chara = text;
    }
    if (type === 'IEND') break;
  }

  const b64 = ccv3 ?? chara;            // ccv3 优先
  if (!b64) throw new Error('No PNG metadata.');
  return base64ToUtf8(b64);
}

function base64ToUtf8(b64: string): string {
  const bin = atob(b64);                          // 二进制字符串
  const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  return new TextDecoder('utf-8').decode(bytes);  // 卡 JSON 是 UTF-8
}
```

#### 写：图 + JSON → PNG 卡

思路：**保留原图所有 chunk 的原始字节（含各自 CRC），只删旧 chara/ccv3、在 IEND 前插新 tEXt、
只给新 chunk 算 CRC**。这样不必重算 IDAT 的 CRC，也绝不破坏图像。

```ts
function utf8ToBase64(s: string): string {
  const bytes = new TextEncoder().encode(s);      // UTF-8
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

function makeTextChunk(keyword: string, text: string): Uint8Array {
  const kw = latin1Bytes(keyword);                // ASCII，直接用 charCode
  const tx = latin1Bytes(text);                   // base64 是 ASCII
  const data = new Uint8Array(kw.length + 1 + tx.length);
  data.set(kw, 0);
  data[kw.length] = 0;
  data.set(tx, kw.length + 1);
  return encodeChunk('tEXt', data);               // 见下：len+type+data+crc
}

function encodeChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length, false);
  const typeBytes = latin1Bytes(type);
  out.set(typeBytes, 4);
  out.set(data, 8);
  const crc = crc32(out.subarray(4, 8 + data.length)); // CRC over type+data
  view.setUint32(8 + data.length, crc >>> 0, false);
  return out;
}

// cardJson: 完整 v2/v3 对象；imageBuf: 原 PNG 字节
function writeCardToPng(imageBuf: Uint8Array, cardJson: string, alsoV3 = true): Uint8Array {
  const parts: Uint8Array[] = [imageBuf.subarray(0, 8)]; // 签名
  const view = new DataView(imageBuf.buffer, imageBuf.byteOffset, imageBuf.byteLength);
  let off = 8;

  const chunkList: Array<{ type: string; raw: Uint8Array; data: Uint8Array }> = [];
  while (off + 8 <= imageBuf.length) {
    const len = view.getUint32(off, false);
    const end = off + 12 + len;
    chunkList.push({
      type: new TextDecoder('latin1').decode(imageBuf.subarray(off + 4, off + 8)),
      raw: imageBuf.subarray(off, end),            // 原样保留（含 CRC）
      data: imageBuf.subarray(off + 8, off + 8 + len),
    });
    off = end;
    if (chunkList[chunkList.length - 1].type === 'IEND') break;
  }

  // 过滤旧 chara/ccv3
  const kept = chunkList.filter((c) => {
    if (c.type !== 'tEXt') return true;
    const nul = c.data.indexOf(0);
    if (nul < 0) return true;
    const kw = new TextDecoder('latin1').decode(c.data.subarray(0, nul)).toLowerCase();
    return kw !== 'chara' && kw !== 'ccv3';
  });

  const newChunks: Uint8Array[] = [];
  for (const c of kept) {
    if (c.type === 'IEND') {
      newChunks.push(makeTextChunk('chara', utf8ToBase64(cardJson)));
      if (alsoV3) {
        const v3 = JSON.parse(cardJson);
        v3.spec = 'chara_card_v3'; v3.spec_version = '3.0';
        // ★ 与 ST 不同：AIGX 若写 v3 应补 v3 必填项（group_only_greetings 等）
        newChunks.push(makeTextChunk('ccv3', utf8ToBase64(JSON.stringify(v3))));
      }
    }
    newChunks.push(c.raw);
  }

  // 拼接
  const total = newChunks.reduce((n, c) => n + c.length, 8);
  const out = new Uint8Array(total);
  out.set(imageBuf.subarray(0, 8), 0);
  let p = 8;
  for (const c of newChunks) { out.set(c, p); p += c.length; }
  return out;
}

function latin1Bytes(s: string): Uint8Array {
  const a = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) a[i] = s.charCodeAt(i) & 0xff;
  return a;
}
```

CRC32 表驱动（PNG 标准多项式 `0xEDB88320`）：

```ts
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
```

**边界与注意**：

- 只处理 `tEXt`；遇到 `zTXt`/`iTXt` 一律忽略（与 ST 行为一致）。别人用 iTXt 写的卡 ST 也读不了，不是 AIGX 的锅。
- **APNG** 也是合法 PNG，chunk 遍历同样适用（ST 读 APNG 时直接按 buffer 读，`characters.js:328-332`）。
- 大图内存：`utf8ToBase64` 的 `for...of` 拼接对「卡 JSON」足够（KB 级）；不要用它处理图像字节。
- 写回时必须保证 `IEND` 是最后一个 chunk（PNG 规范）；上面实现把新 tEXt 插在 IEND 之前、再 push IEND，符合。
- 卡 JSON 若含非 BMP 字符（emoji），`TextEncoder` 正确处理 UTF-8；`atob/btoa` 只处理 Latin-1，故必须走 `Uint8Array` 中转（已示范）。

---

## 2. v3 spec 与 v2 差异

> 依据：ST `src/character-card-parser.js`、`src/validator/TavernCardValidator.js`、
> `src/charx.js`，以及 v3 官方规范（kwaroran/character-card-spec-v3 `SPEC_V3.md`，WebFetch 核验）。

### 2.1 顶层

| 字段 | v2 | v3 | 说明 |
|---|---|---|---|
| `spec` | `"chara_card_v2"` | `"chara_card_v3"` | 不等则不应按该版本处理 |
| `spec_version` | `"2.0"` | `"3.0"` | v3 按 float 比较，`[3.0,4.0)` 视为 v3 |
| `data` | 对象 | 对象 | 载荷 |

### 2.2 `data` 段：v2 保留字段（v3 中全部 required）

`name, description, tags[], creator, character_version, mes_example, extensions{}, system_prompt,
post_history_instructions, first_mes, alternate_greetings[], personality, scenario, creator_notes`。

变化点：

- `creator_notes`：v2 为新增字段；v3 required，若 `creator_notes_multilingual` 有对应语言则优先显示后者。
- `character_book`：v2 可选；v3 可选，但若存在必须是 v3 **Lorebook** 对象（entry 增 `use_regex` 必填、`constant` 必须实现）。

### 2.3 v3 新增字段

| 字段 | 类型 | 状态 | 语义 |
|---|---|---|---|
| `group_only_greetings` | `string[]` | **required（可为空）** | 仅群聊可用的额外开场白 |
| `nickname` | `string` | optional | 存在时 `{{char}}`/`<char>`/`<bot>` 替换为此值 |
| `creator_notes_multilingual` | `Record<ISO639-1,string>` | optional | 多语言作者注 |
| `source` | `string[]` | optional | 卡来源 ID/URL，仅追加不删改 |
| `creation_date` | `number` | optional | Unix 秒（UTC），创建时写入、不可编辑 |
| `modification_date` | `number` | optional | Unix 秒（UTC），导出时更新 |
| `assets` | `Asset[]` | optional | 缺省等价 `[{type:'icon',uri:'ccdefault:',name:'main',ext:'png'}]` |

`Asset = { type, uri, name, ext }`（均 required）：`type ∈ {icon, background, user_icon, emotion, x_*}`；
`uri` 支持 http(s)、`data:`、`embeded://path`、`ccdefault:`。ST 的 CharX 解析器（`src/charx.js:173-241`）
已按这套 `assets` 读 icon/background/emotion。

### 2.4 ccv3 与 chara 共存规则

- **读**：两者都在 → **用 ccv3**（§1.3）。
- **写**：ST 同时写 chara + ccv3；ccv3 由 v2 data 套壳生成（**不补 v3 必填**）。
- **AIGX 建议**：导出时按用户选择写 `chara`(v2) / `ccv3`(v3) / 两者；若写 ccv3，**补齐**
  `group_only_greetings: []` 等必填项，避免产出「看似 v3 实则不合规」的卡。

### 2.5 兼容矩阵（ST 行为）

| 场景 | ST 行为 |
|---|---|
| 导入 PNG 只有 chara(v2) | 正常，`readFromV2` 归一 |
| 导入 PNG 只有 ccv3(v3) | 正常（`read` 返回 v3 JSON；`data` 直用） |
| 两者都有 | ccv3 优先 |
| v3 卡缺 `group_only_greetings` | ST validator 放行（v3 只校验 spec/version/data 是对象） |
| `json`/`charx`/`byaf` 导入 | 各走专用 parser（`characters.js:1568-1575`），AIGX 本期只做 png+json |

---

## 3. 字段全集对照表（ST ↔ DreamCharacter）

> 「现状」列：**已有**=字段存在且读写；**丢失**=导入/导出时丢弃；**硬编码**=写死值；
> **缺失**=DreamCharacter 无此字段；**存不消费**=存了但装配 prompt 不用。

### 3.1 v2 `data` 字段

| ST v2 字段 | 路径 | AIGX 字段 | 现状 | 备注 |
|---|---|---|---|---|
| `name` | `data.name` | `name` | 已有 | |
| `description` | `data.description` | `description` | 已有 | |
| `personality` | `data.personality` | `personality` | 已有 | |
| `scenario` | `data.scenario` | `scenario` | 已有 | |
| `first_mes` | `data.first_mes` | `firstMessage` | 已有 | |
| `mes_example` | `data.mes_example` | `exampleDialogue` | 已有 | |
| `system_prompt` | `data.system_prompt` | `systemPrompt` | 已有 | 装配进「附加要求」段 |
| `post_history_instructions` | `data.post_history_instructions` | — | **硬编码** | 导出恒 `''`，导入不读（`dreamland.ts:821`） |
| `creator_notes` | `data.creator_notes` | — | **丢失** | 导入不读、导出不写（v2 validator 必填项，故 AIGX 导出的卡严格校验会挂，ST 因 `_.get` 兜底可导入） |
| `creator` | `data.creator` | — | **硬编码** | 导出 `'AIGX 心动梦境'`，导入丢弃原作者 |
| `character_version` | `data.character_version` | — | **硬编码** | 导出 `'1.0'`，导入丢弃 |
| `tags` | `data.tags[]` | `tags[]` | 已有 | |
| `alternate_greetings` | `data.alternate_greetings[]` | `alternateGreetings[]` | 已有 | |
| `character_book` | `data.character_book` | `characterBook` | 已有（存不消费→已消费） | 见 §7；`selectLoreEntries` 已用 |
| `extensions` | `data.extensions{}` | 仅 `dreamland_tagline`/`dreamland_avatar` | **丢失（覆盖）** | 导出 `extensions` 整体被 `{dreamland_tagline,dreamland_avatar}` 覆盖（`dreamland.ts:827`），其余键全丢 |

### 3.2 `data.extensions` 私有键（ST）

| 扩展键 | 类型 | 语义 | AIGX 现状 |
|---|---|---|---|
| `talkativeness` | number 0–1 | 群聊发言倾向（默认 0.5） | **缺失**（不读不写） |
| `fav` | boolean | 收藏（仅排序/筛选，不进 prompt） | **缺失** |
| `world` | string | 绑定的**独立世界书名**（非 character_book） | **缺失** |
| `depth_prompt` | `{prompt,depth,role}` | 角色级深度注入（见 §4） | **缺失** |
| `regex_scripts` | `RegexScriptData[]` | 角色自带正则改写 | **缺失**（不做） |
| `pygmalion_id` / `github_repo` / `source_url` / `chub` / `risuai` / `sd_character_prompt` | 各形态 | 外部工具私有 | **缺失**（透传即可，勿解析） |

### 3.3 v1 平铺 & ST 服务端私有

| 字段 | 说明 | AIGX |
|---|---|---|
| `creatorcomment`(v1) | v1 的 creator notes | 不读（`fromCharacterCard` 认 v1 时只看 name/desc/…） |
| `avatar`/`chat`/`create_date` | ST 服务端元数据（文件/会话） | 不在卡 JSON 语义内；AIGX 用 `avatar` 字段但含义是 emoji/URL（见下） |

> AIGX 的 `avatar` 字段是「emoji 或图片 URL」（`dreamland.ts:80`），与 ST 的 `avatar`（PNG 文件名/唯一 id）
> **同名不同义**。导出时 AIGX 把它塞进 `extensions.dreamland_avatar`，不污染 ST 的 `avatar` 语义——这点是对的，应保留。

### 3.4 v3 新增字段

| v3 字段 | AIGX 现状 |
|---|---|
| `group_only_greetings` | **缺失** |
| `nickname` | **缺失** |
| `creator_notes_multilingual` | **缺失** |
| `source` | **缺失** |
| `creation_date` / `modification_date` | **缺失**（AIGX 有 `createdAt/updatedAt`，毫秒；语义近似可映射） |
| `assets` | **缺失**（不做，见 §8） |

### 3.5 字段保真的根因

- `toCharacterCardV2`（`dreamland.ts:809-830`）只写白名单字段，`extensions` 写死两键 → **导出即丢**。
- `fromCharacterCard`（`dreamland.ts:837-868`）只读 `dreamland_avatar/dreamland_tagline` 两个扩展，
  其余字段/扩展 → **导入即丢**。
- 结论：要「别人的卡能进来、出去不丢」，DreamCharacter 必须扩字段 **且** 保留原始 `extensions`（甚至整份原始卡快照）。

---

## 4. depth_prompt 语义

**存储**：`data.extensions.depth_prompt = { prompt: string, depth: number, role: 'system'|'user'|'assistant' }`
（`char-data.js:73-76`；默认值 `depth=4`、`role='system'`，见 `script.js:549-551`、`characters.js:620-626`）。

### 4.1 depth 数值含义

- `depth` = **距对话末尾的消息条数**，作为插入位置。
- `depth=0` → 插在**最后一条消息之后**（历史最末尾）。
- `depth=1` → 插在最后 1 条消息之前；`depth=4`（默认）→ 插在倒数第 4 条之前。
- 实现证据：`doChatInject`（`script.js:5628-5678`）把 messages `reverse()` 后，`injectIdx = i + totalInserted`；
  OpenAI 路径同构（`openai.js:810-874`）。`MAX_INJECTION_DEPTH = 10000`（`script.js:500`），实际由用户深度决定。

### 4.2 role 三态

- `system` → 以 system/narrator 身份插入（默认）。
- `user` → 以 user 身份。
- `assistant` → 以 assistant 身份。
- 映射：`getExtensionPromptRoleByName`（`script.js:8942-8960`）`system=0,user=1,assistant=2`；未知回落 system。

### 4.3 注入位置与拼装顺序

depth_prompt 走 **`setExtensionPrompt(..., extension_prompt_types.IN_CHAT, depth, ..., role)`**
（`script.js:4482-4485`），即**注入进消息历史**，不是 system prompt 块。

ST 一次生成的完整顺序（OpenAI 路径，`Default.json` 的 `prompt_order` + story_string）：

```
[system 区] anchorBefore → main → worldInfoBefore → description → personality → scenario
            → worldInfoAfter → personaDescription → anchorAfter
[dialogueExamples]
[chatHistory]   ← 在此区段内按 depth 插入：character depth_prompt / persona AT_DEPTH / WI at_depth
[jailbreak]     ← post_history_instructions（角色卡 PHI 覆盖时）
```

story_string 默认模板（`default/content/presets/context/Default.json`）证实 system 区顺序：
`anchorBefore → system → wiBefore → description → personality → scenario → wiAfter → persona → anchorAfter`。

> 相对关系：**世界书（before/after_char）在 system 区**；**depth_prompt 在历史区**、更靠近末尾；
> **post_history_instructions 在历史之后/末尾**（非 OpenAI 路径是 `coreChat.push` 到最末，`script.js:4748-4765`）。

### 4.4 AIGX 可行落法

AIGX 的 `Chat.tsx` 发送时 `body.history = wireHistory.slice(0, -1)`（`Chat.tsx:738` 附近），
system prompt 单独 `body.system_prompt`。要复刻 depth_prompt：

- 在组装 `history` 时，按 `depth` 从末尾数插入一条 `{role: depth_prompt.role, content: depth_prompt.prompt}`；
- 由于我们 history 是显式数组，可直接 `splice(len - depth, 0, msg)`（注意 depth=0 语义 = 末尾之后 → 追加）；
- 不进 `composeSystemPrompt`（否则位置语义变了）。

---

## 5. 群聊字段语义

### 5.1 `group_only_greetings`

- **v3 规范**：`data.group_only_greetings: string[]`（required，可为空），「仅用于群聊的额外开场白」。
- **ST 实现现状**：源码中**未消费**（对 `public/`、`src/` 全量 grep `group_only_greetings` / `group_only` 均无命中）。
  群聊首条消息只从 `first_mes + alternate_greetings` 随机取（`group-chats.js:578-585`）。
- **结论**：这是 v3 规范定义、ST 尚未接线的字段。AIGX 若做群聊，可自定义其语义：
  群聊开局时把 `group_only_greetings` 追加进开场白候选池；单聊不展示。

### 5.2 `talkativeness`（0–1）

- 存于 `data.extensions.talkativeness`，默认 `0.5`，UI slider `min=0 max=1 step=0.05`（`index.html:6642`）。
- **只在群聊 NATURAL 激活策略使用**（`group-chats.js:1242-1316`）：

```
shuffle(成员) 后逐个：
  roll = Math.random()
  talkativeness = isNaN(char.talkativeness) ? 0.5 : Number(char.talkativeness)
  if (talkativeness >= roll) 激活该角色
  if (talkativeness > 0) 记入 chattyMembers
若无人被激活 → 从 chattyMembers（若空则全体）随机抽 1 个
```

- 含义：数值越高，每轮被 roll 中（发言）概率越大；`0` 永不被 roll 中，仅当全员 0 时作为兜底随机。
- **不是**权重和，而是逐人独立 `Bernoulli(talkativeness)`。

### 5.3 群聊激活策略与生成模式（完整枚举）

`group_activation_strategy`（`group-chats.js:122-127`）：

| 值 | 名 | 行为 |
|---|---|---|
| 0 | `NATURAL`（默认） | 先按输入提及（名字命中）激活；再按 talkativeness 随机激活；无人则兜底随机 |
| 1 | `LIST` | 按成员列表顺序依次发言 |
| 2 | `MANUAL` | 仅用户手动指定（`force_chid`） |
| 3 | `POOLED` | 优先选「自上次用户发言后还没说过」的成员，否则排除上一位随机 |

`group_generation_mode`（`group-chats.js:129-133`）：

| 值 | 名 | 行为 |
|---|---|---|
| 0 | `SWAP`（默认） | 每个被激活角色各自独立生成（各用自己 card） |
| 1 | `APPEND` | 把所有成员 card 合并进一个 prompt（`getGroupCharacterCardsLazy`，`group-chats.js:497-571`） |
| 2 | `APPEND_DISABLED` | 同 APPEND，但含被禁用成员 |

> AIGX 现状：`composeGroupSystemPrompt` 把全部角色塞一个 system prompt，靠模型自报「【角色名】」；
> 等价于 APPEND 的「合并 card」思路，但**没有 talkativeness 选角**、**没有 SWAP 各自生成**。
> 若要对齐「多角色按倾向轮流说话」，需在客户端实现一次 NATURAL 选角，再只让被选角色发言（或逐个请求）。

---

## 6. Personas 结构（用户人设）

### 6.1 数据结构（`public/scripts/personas.js` + `power-user.js`）

```ts
// 名字表：avatarId -> 人设名
power_user.personas: Record<string, string>;

// 详情表：avatarId -> 详情
power_user.persona_descriptions: Record<string, {
  description: string;
  position: number;          // persona_description_positions
  depth: number;             // 默认 2
  role: number;              // 0=system 1=user 2=assistant，默认 0
  lorebook: string;          // 绑定的独立世界书名，默认 ''
  title: string;
  connections: Array<{ type: 'character' | 'group'; id: string }>;
}>;

// 当前生效的全局镜像
power_user.persona_description: string;
power_user.persona_description_position: number;  // 默认 IN_PROMPT(0)
power_user.persona_description_depth: number;     // 默认 2
power_user.persona_description_role: number;      // 默认 0
power_user.persona_description_lorebook: string;  // 默认 ''
```

- 默认值：`power-user.js:291-294`；`DEFAULT_DEPTH=2`、`DEFAULT_ROLE=0`（`personas.js:104-105`）。
- 初始化：`initPersona(avatarId, name, description, title, {position, depth, role, lorebook, silent})`（`personas.js:515-537`）。

### 6.2 position 档位（`personas.js:88-98`）

| 值 | 名 | 注入方式 |
|---|---|---|
| 0 | `IN_PROMPT`（默认） | 作为 system prompt 的 `personaDescription` 段（在 scenario 之后、examples 之前；`openai.js:1432-1434`） |
| 1 | `AFTER_CHAR` | **已废弃**，内部转 IN_PROMPT（`personas.js:626-628`） |
| 2 | `TOP_AN` | 合并进 Author's Note 顶部 |
| 3 | `BOTTOM_AN` | 合并进 Author's Note 底部 |
| 4 | `AT_DEPTH` | 以 IN_CHAT 注入历史，位置 = `persona_description_depth`，role = `persona_description_role`（`script.js:3222-3224`） |
| 9 | `NONE` | 不注入 |

### 6.3 connections（人设↔角色自动绑定）

`connections: [{type:'character'|'group', id}]`（`personas.js:691`）：当与某角色/群聊开聊时，
若当前人设有指向它的 connection，则自动切换为该人设（配合 `persona_allow_multi_connections` 设置）。

### 6.4 与角色卡如何叠加进 prompt

- **IN_PROMPT**：人设描述进入 system 区 `persona` 段（story_string 里 `{{persona}}`），位置在 `wiAfter` 之后。
- **AT_DEPTH**：人设描述作为 IN_CHAT 注入历史（与 depth_prompt 同机制，但 key 是 `PERSONA_DESCRIPTION`）。
- **TOP_AN/BOTTOM_AN**：并入 Author's Note（NOTE_MODULE）。
- **NONE**：只用名字（`{{user}}` 替换），不注入描述。

> AIGX 现状：**完全没有 Personas 概念**。用户侧身份只有 `{{user}}`/名字，没有可编辑人设描述、没有 position/depth、
> 没有 connections。要做需新增一套 `UserPersona` 存储 + 装配进 `composeSystemPrompt`（或 history 注入）。

---

## 7. 独立世界书 vs 卡片 `character_book`

### 7.1 ST 的两套世界书

| 形态 | 位置 | 共享性 | 绑定方式 |
|---|---|---|---|
| **卡片内 `character_book`** | 卡 JSON `data.character_book` | 随卡走，**单卡私有** | 导入卡即带；`checkEmbeddedWorld` 提示可「导入为独立世界书」（`world-info.js:5691-5770`） |
| **独立世界书（World Info 文件）** | 服务端 `world_names` 文件集 | **跨卡/跨会话共享** | 全局 `selected_world_info[]`；角色 `extensions.world`；`world_info.charLore[].extraBooks`；chat 级 `chat_metadata.world_info`；persona 级 `persona_description_lorebook` |

- 合并顺序（`getSortedEntries`，`world-info.js:4590-4644`）：
  `chatLore → personaLore → [characterLore / globalLore 按 world_info_character_strategy]`。
  策略：`evenly(0)` 混合、`character_first(1, 默认)` 角色在前、`global_first(2)` 全局在前。
- `character_book` 的 entry 在 ST 内部会转成 `world_info` 条目结构（`convertCharacterBook`，`world-info.js:5617-5674`），
  字段映射：`keys→key`、`secondary_keys→keysecondary`、`insertion_order→order`、`position:'before_char'→0/after_char→1`、
  `enabled→!disable` 等，并把原对象留在 `originalData`（导出时还原）。
- **去重**：`getCharacterLore` 会跳过已在全局/chat/persona 激活的同名 world（`world-info.js:4498-4512`）。

### 7.2 AIGX 是否值得做独立世界书？

**判断：本期不做，保留 `character_book` 单卡内嵌即可。理由**：

1. AIGX 的 `selectLoreEntries`（`dreamland.ts:614-637`）已覆盖「关键词触发 + constant + insertion_order + before/after_char」，
   满足单卡叙事需求；独立世界书的价值主要在「**多卡共享同一世界观**」。
2. 做独立世界书需：全局世界书库、卡↔书绑定（`extensions.world`/extraBooks）、chat/persona 级绑定、合并排序策略、
   跨用户存储——工程量远超当前范围，且 AIGX 无对应 UI 需求。
3. **可做（远期）**：当出现「同一世界观多角色卡复用同一 lorebook」的真实诉求时，加一层「共享书库 + 卡按名引用」即可；
   数据模型上可让 `characterBook` 支持 `{ ref: bookId }` 形态，读取时展开。

---

## 8. 差距矩阵与建议优先级

### 8.1 差距矩阵

| 能力 | ST | AIGX 现状 | 差距 |
|---|---|---|---|
| PNG 卡读（chara/ccv3） | ✅ | ❌ 只认 JSON | **大** |
| PNG 卡写（chara/ccv3） | ✅ | ❌ 只导出 JSON | **大** |
| v2 字段全集 | ✅ | 子集 | 中（丢 creator_notes/creator/character_version/PHI） |
| v3 spec | ✅（宽松） | ❌ | 中 |
| extensions 透传 | ✅ | ❌ 覆盖 | **大**（往返丢数据） |
| depth_prompt | ✅（IN_CHAT 注入） | ❌ | 中 |
| post_history_instructions | ✅（jailbreak 位） | 硬编码空 | 中 |
| creator_notes 展示 | ✅ | ❌ | 小 |
| talkativeness 群聊选角 | ✅ | ❌ | 中 |
| group_only_greetings | 规范有/ST 未接线 | ❌ | 小 |
| 群聊 APPEND/SWAP 生成模式 | ✅ | 近似 APPEND | 中 |
| Personas | ✅ | ❌ | **大**（新子系统） |
| 独立世界书 | ✅ | ❌（character_book 够用） | 不做 |
| 收藏 fav / 复制 / 批量导入 | ✅ | ❌（fav）；复制/批量导入未查 | 小/中 |
| assets/emotion/CHARX/BYAF | ✅ | ❌ | 不做 |
| regex_scripts 执行 | ✅ | ❌ | 不做 |

### 8.2 建议优先级

**必做（P0，保真与互通，缺一不可）**

1. **PNG 卡读/写（纯浏览器，§1.4 伪代码可直接落地）**：读优先 ccv3 再 chara；写同时产出 chara(+可选 ccv3)。
   不引库，自写 CRC32 + chunk 遍历。
2. **字段保真 + 原始快照**：DreamCharacter 扩字段 `creatorNotes / creator / characterVersion /
   postHistoryInstructions / extensions(Record<string,unknown>) / groupOnlyGreetings / nickname`；
   并在卡对象上保留 `rawCard`（导入时的原始 JSON）或至少完整 `extensions`，
   **导出时以原始为底、只覆盖 AIGX 已知字段**，杜绝 §3.5 的覆盖丢数据。
3. **v3 识别与合规写出**：导入认 `chara_card_v3`；导出 v3 时补 `group_only_greetings: []` 等必填项。
4. **修 `toCharacterCardV2` 的 extensions 覆盖**（`dreamland.ts:827`）与 `fromCharacterCard` 的只读两键（`:846-847`）。

**可做（P1，体验对齐，按价值排序）**

5. **depth_prompt 注入**（§4.4）：history 按 depth 插入；先支持 system/user/assistant 三态与默认 4。
6. **post_history_instructions**：作为历史末尾的附加 system/user 消息注入（对齐 jailbreak 位）；
   读卡时不再硬编码空。
7. **creator_notes 展示**：编辑弹窗/详情页只读展示（不进 prompt）。
8. **talkativeness 群聊选角**：客户端实现一次 NATURAL（`random()<=talkativeness` + chatty 兜底），
   再让被选角色发言；需先有 Persona/群聊 UI。
9. **group_only_greetings**：群聊开局并入开场白候选池（自定义语义，因 ST 未接线）。
10. **fav 收藏 + 复制 + 批量导入**：管理功能，非格式问题。

**不做（P2，明确排除）**

11. `assets`/`emotion`/CHARX/BYAF/表情立绘（无 UI 与资产管线）。
12. `regex_scripts` 执行、递归世界书、概率/分组/向量/时间效应（`selectLoreEntries` 已明确不消费）。
13. 独立世界书共享库（§7.2，远期按需）。
14. Personas 的 `connections`/`lorebook`/`TOP_AN/BOTTOM_AN` 等高级档位（先做 name+description+IN_PROMPT 即可）。

### 8.3 实施顺序建议（给 architect）

```
① PNG 读写工具（lib，纯函数 + 单测：读 ST 样本卡 / 写后回读一致 / CRC 正确）
② DreamCharacter 扩字段 + 原始 extensions 保真（改 normalize/from/to）
③ v3 识别 + 合规 ccv3 写出
④ UI：导入接受 .png/.json；导出可选 v2/v3
⑤ depth_prompt + PHI 注入（Chat 组装 history 处）
⑥ 群聊 talkativeness/group_only_greetings（依赖群聊 UI）
⑦ Personas 基础版（name/description/IN_PROMPT）
```

---

## 附录 A：关键函数签名与位置速查

| 函数 | 文件:行 | 作用 |
|---|---|---|
| `write(image, data)` | `src/character-card-parser.js:15` | PNG 写入 chara(+ccv3) |
| `read(image)` | `src/character-card-parser.js:54` | PNG 读出 JSON（ccv3 优先） |
| `parse(cardUrl, format)` | `src/character-card-parser.js:86` | 仅支持 `png` |
| `encode(chunks)` | `src/png/encode.js:9` | chunk 序列化 + CRC |
| `getCharaCardV2(json, dirs, hoist)` | `src/endpoints/characters.js:450` | v1→v2 归一 / v2 直读 |
| `convertToV2(char, dirs)` | `:469` | v1 平铺转 v2 |
| `readFromV2(char)` | `:504` | v2 读取 + 默认值兜底（talkativeness 0.5 / fav false） |
| `charaFormatData(data, dirs)` | `:565` | 表单→v2 卡（含 depth_prompt 默认 4/system） |
| `convertWorldInfoToCharacterBook(name, entries)` | `:663` | 独立世界书→character_book |
| `unsetPrivateFields(char)` | `:498` | 导出前清 `fav`/`chat` |
| `TavernCardValidator.validate()` | `src/validator/TavernCardValidator.js:32` | V1/V2/V3 校验 |
| `getGroupDepthPrompts(groupId, chid)` | `public/scripts/group-chats.js:426` | 群聊各成员 depth_prompt |
| `getGroupCharacterCardsLazy(groupId, chid)` | `:497` | APPEND 模式合并 card |
| `getFirstCharacterMessage(character)` | `:578` | 群聊首条（first_mes+alternate） |
| `activateNaturalOrder(...)` | `:1242` | talkativeness 选角 |
| `activatePooledOrder(...)` | `:1197` | POOLED 选角 |
| `initPersona(avatarId, name, desc, title, opts)` | `public/scripts/personas.js:515` | 人设初始化 |
| `persona_description_positions` | `personas.js:88` | 位置枚举 |
| `getCharacterCardFieldsLazy({chid})` | `public/script.js:3402` | 卡字段懒求值（含 depth/PHI/creatorNotes） |
| `setExtensionPrompt(key,val,pos,depth,scan,role,filter)` | `script.js:8926` | 扩展提示注册 |
| `doChatInject(messages, isContinue)` | `script.js:5628` | 非 OpenAI 路径 IN_CHAT 注入 |
| `populationInjectionPrompts(prompts, messages)` | `public/scripts/openai.js:810` | OpenAI 路径 IN_CHAT 注入 |
| `convertCharacterBook(characterBook)` | `public/scripts/world-info.js:5617` | character_book→WI 条目 |
| `getSortedEntries()` | `world-info.js:4590` | 多源世界书合并排序 |
| `MAX_INJECTION_DEPTH` | `script.js:500` | 10000 |

## 附录 B：默认值速查

| 常量 | 值 | 出处 |
|---|---|---|
| `talkativeness_default` | `0.5` | `script.js:549` |
| `depth_prompt_depth_default` | `4` | `script.js:550` |
| `depth_prompt_role_default` | `'system'` | `script.js:551` |
| persona `DEFAULT_DEPTH` | `2` | `personas.js:104` |
| persona `DEFAULT_ROLE` | `0`(system) | `personas.js:105` |
| `world_info_depth` | `2` | `world-info.js:69` |
| `world_info_budget` | `25` | `world-info.js:73` |
| `world_info_character_strategy` | `character_first(1)` | `world-info.js:80` |
| `world_info_insertion_strategy` | `{evenly:0, character_first:1, global_first:2}` | `world-info.js:27-31` |
| `group_activation_strategy` | `{NATURAL:0, LIST:1, MANUAL:2, POOLED:3}` | `group-chats.js:122` |
| `group_generation_mode` | `{SWAP:0, APPEND:1, APPEND_DISABLED:2}` | `group-chats.js:129` |
| `extension_prompt_types` | `{NONE:-1, IN_PROMPT:0, IN_CHAT:1, BEFORE_PROMPT:2}` | `script.js:484` |
| `extension_prompt_roles` | `{SYSTEM:0, USER:1, ASSISTANT:2}` | `script.js:494` |
| `world_info_position` | `{before:0, after:1, ANTop:2, ANBottom:3, atDepth:4, EMTop:5, EMBottom:6, outlet:7}` | `world-info.js:855` |

---

## 附录 C：未确定项

- **`group_only_greetings` 在 ST 群聊里的实际选择逻辑**：源码未见消费，规范只说「仅群聊」。ST 未来版本可能接线，
  当前按「追加进群聊开场候选池」自定义实现即可，不追求与 ST 一致（ST 尚无可对齐行为）。
- **`nickname` 的宏替换细节**：v3 规范要求替换 `{{char}}/<char>/<bot>`；ST 1.19.1 源码未见 `nickname` 读取
  （grep 无命中），故 AIGX 可先只存不用，待需要时再实现。
- **APNG 卡的 tEXt 位置**：APNG 的 `acTL`/`fcTL`/`fdAT` 与 tEXt 共存不影响读取（chunk 遍历天然兼容），
  但未实测 ST 对 APNG 的导出行为。
- **AIGX 后端是否需存 v3 字段**：`src/dreamland/mod.rs` 目前 `DreamCharacterCard` 无 v3 字段；扩字段需同步
  `#[serde(default)]`，并注意 camelCase 命名（`groupOnlyGreetings` 等）。
