// 余额查询全局调度端点（独立文件，由 api/index.ts barrel 合并进统一 `api` 对象）。
//
// 契约（对齐云端 beta）：
//   GET/PUT `/api/usage-schedule`（管理员），**扁平 camelCase**，无 envelope：
//   响应额外包含只读 workerAvailable，PUT 仅发送改动字段，
//   返回合并后的完整对象。键名照抄云端 usage_schedule 契约。
//
//   · activeRecheckEnabled      默认关闭  活跃账号定向补查总开关
//   · activeWindowMinutes       1~1440，默认 10  「近期调用过」的判定窗口
//   · activeRecheckSeconds      30~3600，默认 60 调用后补查的最小间隔
//   · activeSettleSeconds       0~300，默认 10    调用结束后等上游落账的缓冲
//   · idleThrottleEnabled       默认关闭  空闲账号降频总开关
//   · idleMinIntervalMinutes    1~1440，默认 10   空闲启用账号的最小刷新间隔
//   · sharedEgressIdleMinMinutes 1~1440，默认 15  多账号共用同一出口时的空闲间隔
//   · disabledMode              "throttle"|"followAccount"|"skip"，本地调度器固定为 "skip"
//   · disabledMinIntervalMinutes 1~1440，默认 20  禁用账号的最小刷新间隔
//   · sharedEgressStaggerEnabled 默认关闭  同出口错峰总开关
//   · sharedEgressStaggerSeconds 5~600，默认 10   同出口相邻两次探测的最小间隔
import { API_BASE, request } from '../client';

/** 禁用账号的刷新策略：降频 / 跟随账号自身间隔 / 不查询 */
export type UsageScheduleDisabledMode = 'throttle' | 'followAccount' | 'skip';

/** 全局余额查询调度配置（GET/PUT 同形；无 envelope） */
export interface UsageScheduleSettings {
  workerAvailable?: boolean;
  activeRecheckEnabled: boolean;
  activeWindowMinutes: number;
  activeRecheckSeconds: number;
  activeSettleSeconds: number;
  idleThrottleEnabled: boolean;
  idleMinIntervalMinutes: number;
  sharedEgressIdleMinMinutes: number;
  disabledMode: UsageScheduleDisabledMode;
  disabledMinIntervalMinutes: number;
  sharedEgressStaggerEnabled: boolean;
  sharedEgressStaggerSeconds: number;
}

/** 契约缺省值（后端未就绪/字段缺省时的展示兜底；与云端一致） */
export const USAGE_SCHEDULE_DEFAULTS: UsageScheduleSettings = {
  activeRecheckEnabled: true,
  activeWindowMinutes: 10,
  activeRecheckSeconds: 60,
  activeSettleSeconds: 10,
  idleThrottleEnabled: true,
  idleMinIntervalMinutes: 10,
  sharedEgressIdleMinMinutes: 15,
  disabledMode: 'throttle',
  disabledMinIntervalMinutes: 20,
  sharedEgressStaggerEnabled: true,
  sharedEgressStaggerSeconds: 10,
};

export const endpoints = {
  /** 读当前全局调度配置（扁平对象） */
  getUsageSchedule: (): Promise<UsageScheduleSettings> =>
    request<UsageScheduleSettings>('GET', `${API_BASE}/usage-schedule`),
  /** 部分更新（只传改动字段）；响应为合并后的完整对象 */
  updateUsageSchedule: (patch: Partial<Omit<UsageScheduleSettings, 'workerAvailable'>>): Promise<UsageScheduleSettings> =>
    request<UsageScheduleSettings>('PUT', `${API_BASE}/usage-schedule`, patch),
};
