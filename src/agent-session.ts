/** Matches the provider's specific conversation cap, not generic HTTP errors. */
export function isProviderTurnLimit(message: string): boolean {
  return /当前会话模型已回复\s*100\s*轮|This conversation has reached 100 model turns/i.test(
    message,
  );
}

export class ProviderTurnLimitError extends Error {
  constructor() {
    super('模型服务的会话轮次已用尽，请提交一条独立的目录查询后重试。');
  }
}

export async function retryWithFreshSession<T>(
  run: () => Promise<T>,
  reset: () => void,
  deadline: number,
): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (
      !(error instanceof ProviderTurnLimitError) ||
      deadline - Date.now() < 30000
    )
      throw error;
    reset();
    return run();
  }
}

/** Read only a bounded prefix of a provider error, including split frames. */
export async function responseReachedTurnLimit(
  response: Response,
): Promise<boolean> {
  if (response.status !== 400 || !response.body) {
    await response.body?.cancel();
    return false;
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let remaining = 8192;
  try {
    while (remaining > 0) {
      const {done, value} = await reader.read();
      if (done) break;
      text += decoder.decode(value.subarray(0, remaining), {stream: true});
      remaining -= value.byteLength;
      if (isProviderTurnLimit(text)) return true;
    }
    try {
      const error = JSON.parse(text) as {error?: {message?: unknown}};
      return (
        typeof error?.error?.message === 'string' &&
        isProviderTurnLimit(error.error.message)
      );
    } catch {
      return false;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}
