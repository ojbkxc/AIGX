/**
 * 任务插件人机验证面板（`ctx.captcha.solve(options)`）。
 *
 * 任务插件在运行中请求人机验证时，请求会出现在这里：管理员查看选项并提交
 * 答案，等待中的任务随即收到结果。面板每 5 秒轮询一次（隐藏标签页跳过），
 * 没有待处理请求时不渲染任何内容；读取失败保持上一次列表，不虚构请求。
 */
import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../../components/ui';
import { useToast } from '../../components/Toast';
import { completeTaskCaptcha, getPendingTaskCaptchas, type TaskCaptchaRequest } from '../../api/taskPlugins';
import { formatDateTime } from '../../lib/format';

export default function ScheduledCaptchaPanel(): JSX.Element | null {
  const { t } = useTranslation();
  const toast = useToast();
  const [requests, setRequests] = useState<TaskCaptchaRequest[]>([]);
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [busyId, setBusyId] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setRequests(await getPendingTaskCaptchas());
    } catch {
      // 读取失败保持上一次列表；不显示虚构的待处理请求。
    }
  }, []);

  useEffect(() => {
    void load();
    const timer = window.setInterval(() => {
      if (typeof document !== 'undefined' && !document.hidden) void load();
    }, 5000);
    return () => window.clearInterval(timer);
  }, [load]);

  if (requests.length === 0) return null;

  const submit = async (request: TaskCaptchaRequest) => {
    const raw = (answers[request.id] ?? '').trim();
    if (!raw) {
      toast(t('请填写人机验证答案'), 'warning');
      return;
    }
    let solution: unknown = raw;
    try {
      solution = JSON.parse(raw);
    } catch {
      solution = raw;
    }
    setBusyId(request.id);
    try {
      const completed = await completeTaskCaptcha(request.id, solution);
      if (completed) {
        toast(t('已提交人机验证答案'), 'success');
        setRequests((prev) => prev.filter((row) => row.id !== request.id));
        setAnswers((prev) => {
          const next = { ...prev };
          delete next[request.id];
          return next;
        });
      } else {
        toast(t('该验证码请求已结束或已被处理'), 'warning');
        void load();
      }
    } catch (error) {
      toast(error instanceof Error ? error.message : String(error), 'error');
    } finally {
      setBusyId(null);
    }
  };

  return (
    <section className="scheduled-captcha-panel" aria-label={t('待处理人机验证')}>
      <h2>{t('待处理人机验证（{{count}}）', { count: requests.length })}</h2>
      <p className="scheduled-hint">
        {t('任务插件运行中请求人机验证：查看选项后提交答案（纯文本或 JSON），等待中的任务会收到结果。')}
      </p>
      <ul className="scheduled-captcha-list">
        {requests.map((request) => (
          <li key={request.id}>
            <div className="scheduled-captcha-meta">
              <code>{request.id}</code>
              <span>{formatDateTime(request.createdAtMs)}</span>
            </div>
            <pre className="scheduled-captcha-options" aria-label={t('人机验证选项')}>
              {JSON.stringify(request.options, null, 2)}
            </pre>
            <div className="scheduled-captcha-answer">
              <input
                className="form-input"
                aria-label={t('人机验证答案：{{id}}', { id: request.id })}
                placeholder={t('答案（纯文本或 JSON）')}
                value={answers[request.id] ?? ''}
                onChange={(event) => setAnswers((prev) => ({ ...prev, [request.id]: event.target.value }))}
              />
              <Button
                size="sm"
                variant="primary"
                loading={busyId === request.id}
                disabled={busyId !== null}
                onClick={() => void submit(request)}
              >
                {t('提交答案')}
              </Button>
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}
