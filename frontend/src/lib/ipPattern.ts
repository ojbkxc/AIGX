/**
 * IP / CIDR 规则校验（与后端 `crate::ip::validate_pattern` 同口径）：
 * 支持 IPv4 / IPv6 精确地址，以及可选 `/0..32`（IPv4）或 `/0..128`（IPv6）前缀。
 */
export function isValidIpPattern(input: string): boolean {
  const value = input.trim();
  if (!value) return false;
  const parts = value.split('/');
  if (parts.length > 2) return false;
  const [address, prefix] = parts;

  if (address.includes(':')) {
    if (prefix !== undefined) {
      if (!/^\d{1,3}$/.test(prefix)) return false;
      if (Number(prefix) > 128) return false;
    }
    try {
      const parsed = new URL(`http://[${address}]/`);
      return parsed.hostname.startsWith('[');
    } catch {
      return false;
    }
  }

  const octets = address.split('.');
  if (octets.length !== 4) return false;
  for (const part of octets) {
    if (!/^\d{1,3}$/.test(part)) return false;
    if (part.length > 1 && part.startsWith('0')) return false;
    if (Number(part) > 255) return false;
  }
  if (prefix !== undefined) {
    if (!/^\d{1,2}$/.test(prefix)) return false;
    if (Number(prefix) > 32) return false;
  }
  return true;
}
