import { describe, it, expect } from 'vitest';
import { SETTINGS_SECTIONS, searchSettings } from './settings-search';

const t = (key: string): string => key;
const cat = (tab: string): string => tab;
const titles = (query: string): string[] =>
  searchSettings(SETTINGS_SECTIONS, query, t, cat).map(result => result.title);

/**
 * 用户按记忆找设置时的口语与同义词：页面上明明有这一项，输入这些词也必须能搜到。
 * 旧词表只覆盖了少量英文名与正式名，`两因素`、`域名白名单`、`外貌`、`cron` 等
 * 常见说法全部落空——这正是「设置里的各种搜索不好用」的直接来源。
 */
describe('settings search colloquial coverage', () => {
  const cases: Array<[string, string]> = [
    ['熔断器', '断路器'],
    ['失败重试', '断路器'],
    ['头像', '个人中心'],
    ['两因素', '安全策略'],
    ['2FA', '安全策略'],
    ['TOTP', '安全策略'],
    ['二次验证', '安全策略'],
    ['渠道商', '供应渠道'],
    ['api key', '供应渠道'],
    ['配额', '使用限额'],
    ['quota', '使用限额'],
    ['用户协议', '公开条款和隐私政策'],
    ['checkin', '每日签到'],
    ['提醒', '通知'],
    ['暗色', '主题'],
    ['外貌', '主题'],
    ['外观', '主题'],
    ['i18n', '语言'],
    ['http2', '网络层'],
    ['prompt', '系统提示词'],
    ['system prompt', '系统提示词'],
    ['联网', '网页工具调用'],
    ['搜索工具', '网页工具调用'],
    ['debug', '调试模式（上游原始报文）'],
    ['queue', '排队等待'],
    ['modelmeta', 'models.dev 模型元数据'],
    ['上传大小', '请求体大小上限'],
    ['告警', '安全监控'],
    ['ip 白名单', 'IP 管理'],
    ['域名白名单', '邮箱白名单'],
    ['邮箱后缀', '邮箱白名单'],
    ['价格', '定价倍率'],
    ['regex', '正则预设'],
    ['issue', '反馈与需求'],
    ['cron', '自动维护'],
  ];

  for (const [query, expected] of cases) {
    it(`finds「${expected}」by「${query}」`, () => {
      expect(titles(query)).toContain(expected);
    });
  }

  it('keeps short latin aliases whole-word so unrelated fields never surface', () => {
    // `cron` 若按子串命中，就会把 micro / synchronize 之类的字段一起带出来。
    for (const probe of ['micro', 'synchronize', 'chromium']) {
      expect(titles(probe)).not.toContain('自动维护');
    }
  });
});
