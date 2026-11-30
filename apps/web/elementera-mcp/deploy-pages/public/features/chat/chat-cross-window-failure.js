function crossWindowFailureSection(error, deskSlip) {
  const fromDesk = deskSlip?.cross_window;
  if (fromDesk && typeof fromDesk === 'object' && fromDesk.mode !== 'off') return fromDesk;
  const direct = error?.details?.cross_window;
  if (direct && typeof direct === 'object') return direct;
  const nested = error?.details?.details?.cross_window;
  return nested && typeof nested === 'object' ? nested : null;
}

export function visibleCrossWindowFailure(error, deskSlip) {
  const section = crossWindowFailureSection(error, deskSlip);
  if (!section || section.status !== '递送失败') return '';
  const requested = Math.max(0, Number(section.requested_turns ?? section.total_requested_turns) || 0);
  const loaded = Math.max(0, Number(section.loaded_turns ?? section.total_loaded_turns) || 0);
  const attempted = Math.max(0, Number(section.attempted_delivered_turns ?? loaded) || 0);
  const chars = Math.max(0, Number(section.attempted_chars ?? section.loaded_chars) || 0);
  const estimated = Math.max(0, Number(section.attempted_estimated_tokens) || 0);
  const type = String(section.provider_error_type || error?.type || 'request_failed');
  const message = String(section.provider_error_message || error?.message || '模型请求失败。');
  const tooLong = ['provider_context_limit', 'provider_body_limit'].includes(String(section.failure_reason || ''));
  const head = tooLong
    ? '这轮跨窗口读取内容太长，provider / 模型未能完成回复。前端没有偷偷裁剪内容，也没有假装递完。'
    : '这轮跨窗口读取没有完成递送。前端没有偷偷裁剪内容，也没有假装递完。';
  return [
    head,
    `requested_turns=${requested}`,
    `loaded_turns=${loaded}`,
    `attempted_delivered_turns=${attempted}`,
    `attempted_chars=${chars}`,
    ...(estimated ? [`estimated_tokens=${estimated}`] : []),
    `provider_error_type=${type}`,
    `provider_error_message=${message}`,
  ].join('\n');
}
