/**
 * 定价单位换算 —— 界面口径与后端存储口径的纯函数。
 *
 * ## 2026-12 重标定：存储即「CNY / 百万 token」
 *
 * 后端 `pricing::ModelPrice` 的 `input_price` / `output_price` / `cache_price`
 * 现为 **CNY / 百万 token**（`price_type = count` 时 `input_price` 为 **CNY / 次**），
 * 与界面口径一致。因此本模块的 `toPerMillion` / `fromPerMillion` 已退化为**恒等**
 * （仅做浮点尾巴规整），保留函数名与签名供既有调用方**零改动**。
 *
 * 历史：曾为「存储 = 每 1K token」，界面每百万 = 存储 × 1000；重标定后后端已改，
 * 这里不再乘/除 1000，否则会把价格放大 1000 倍。
 */

/** 历史换算系数（每百万 = 每 1K × 1000）。重标定后换算已恒等，本常量仅供旧引用保留。 */
export const PER_MILLION_SCALE = 1000;

/** 换算的精度档位：12 位小数。价格最小到「每百万 0.0000001 元」仍可分辨。 */
const ROUND_SCALE = 1e12;

/**
 * 把浮点结果压回可打印的十进制：`0.30000000000000004 → 0.3`、
 * `0.0025000000000000005 → 0.0025`。
 *
 * 非有限值原样返回（NaN / Infinity 由调用方判空），不做「把 NaN 变 0」这类
 * 静默改写——价格算错要比显示空更值得看见。
 */
function roundDecimals(value: number): number {
  if (!Number.isFinite(value)) return value;
  return Math.round(value * ROUND_SCALE) / ROUND_SCALE;
}

/**
 * 存储值（CNY / 百万）→ 界面值（CNY / 百万）：**恒等**，仅规整浮点尾巴。
 *
 * 重标定前是 ×1000（每 1K → 每百万）；现已同口径，不再换算。
 */
export function toPerMillion(storageValue: number): number {
  if (!Number.isFinite(storageValue)) return storageValue;
  return roundDecimals(storageValue);
}

/**
 * 界面值（CNY / 百万）→ 存储值（CNY / 百万）：**恒等**，仅规整浮点尾巴。
 *
 * 重标定前是 ÷1000（每百万 → 每 1K）；现已同口径，写回即原值。
 */
export function fromPerMillion(uiValue: number): number {
  if (!Number.isFinite(uiValue)) return uiValue;
  return roundDecimals(uiValue);
}

/**
 * 展示用格式：去掉浮点尾巴，**只在有小数位时才裁零**。
 *
 * 对齐 `src/purge/fallback_plan.rs::trim_num` 的口径：`1000` 不能被裁成 `1`
 * （否则「每百万 1000 元」会显示成「每百万 1 元」），而 `1.50` 应显示 `1.5`。
 */
export function formatPriceNumber(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return '—';
  if (Math.abs(value) >= 1e21) return String(value); // toFixed 对超大值会抛 RangeError
  const rounded = roundDecimals(value);
  // 极小非零值（|v| < 5e-13，常见于 1K 视图下「每百万不足 5e-10 元」的价）：
  // 12 位小数会把它舍成 0，绝不能显示成 ¥0 —— 改用有效数字保留真实量级（如 5.00e-13）。
  if (rounded === 0 && value !== 0) {
    return value.toPrecision(3);
  }
  const text = rounded.toFixed(12);
  const dot = text.indexOf('.');
  const frac = text.slice(dot + 1).replace(/0+$/, '');
  return frac ? `${text.slice(0, dot)}.${frac}` : text.slice(0, dot);
}

/**
 * 存储值 → 界面展示串（CNY / 百万）：恒等口径。
 *
 * `0.3 → "0.3"`（不带浮点尾巴），`0 → "0"`，`undefined → "—"`。
 */
export function formatPerMillion(storageValue: number | null | undefined): string {
  if (storageValue == null) return '—';
  return formatPriceNumber(storageValue);
}

/**
 * 界面输入串 → 存储值（CNY / 百万）：恒等口径（不再 ÷1000）。
 * 空串按 0（与既有编辑器「留空即 0」的口径一致）。
 */
export function parsePerMillionInput(raw: string): number {
  const text = raw.trim();
  if (text === '') return 0;
  const n = Number(text);
  return Number.isFinite(n) ? n : NaN;
}

/**
 * 官方价折扣：`折 = 我们价 / 官方价 × 10`（中文惯例：0.1 → 1 折、0.25 → 2.5 折）。
 *
 * 无官方价、官方价非正数、或我们价缺失时返回 `null` —— 界面据此显示「未登记」，
 * 绝不把「没填」显示成「1 折」这种凭空折扣。
 */
export function discountRatio(
  ourPrice: number | null | undefined,
  officialPrice: number | null | undefined
): number | null {
  if (ourPrice == null || officialPrice == null) return null;
  const our = Number(ourPrice);
  const official = Number(officialPrice);
  if (!Number.isFinite(our) || !Number.isFinite(official) || official <= 0) return null;
  if (our < 0) return null;
  return our / official;
}

/**
 * 折扣比率 → 中文「折」表述，保留一位小数。
 *
 * `0.1 → "1 折"`、`0.25 → "2.5 折"`、`0.05 → "0.5 折"`。
 * 比率 ≥ 1（不低于官方价）由调用方判，这里只负责表述。
 */
export function formatDiscount(ratio: number): string {
  const zhe = Math.round(ratio * 10 * 10) / 10;
  return `${formatPriceNumber(zhe)} 折`;
}
