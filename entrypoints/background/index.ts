import { browser } from "wxt/browser";
import { getPlatform } from "../../src/shared/platforms";
import {
  MESSAGE_TYPES,
  isRuntimeMessage,
  type CheckLoginsResponse,
  type CheckPlatformLoginResponse,
  type ConfirmPlatformPublishedResponse,
  type FillPlatformResponse,
  type GetJobStateResponse,
  type StartDistributionResponse,
  type StopDistributionResponse
} from "../../src/shared/messages";
import { getJobState, saveDraft, saveJobState } from "../../src/shared/storage";
import type { DistributionRequest, JobState, PlatformFillPayload, PlatformResult } from "../../src/shared/types";

let distributing = false;
const cancelledJobIds = new Set<string>();
const DISTRIBUTION_TAB_GROUP_STORAGE_KEY = "contentDistributor:distributionTabGroupId";
const DISTRIBUTION_TAB_GROUP_TITLE = "FlowPost 分发";

export default defineBackground(() => {
  browser.action.onClicked.addListener(() => {
    void openOptionsPage();
  });

  browser.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (_sender.url !== browser.runtime.getURL("/options.html") || !isRuntimeMessage(message)) return undefined;

    if (message.type === MESSAGE_TYPES.GET_JOB_STATE) {
      void getJobState()
        .then((job): GetJobStateResponse => ({ ok: true, job }))
        .catch((error): GetJobStateResponse => ({ ok: false, error: describeError(error) }))
        .then(sendResponse);
      return true;
    }

    if (message.type === MESSAGE_TYPES.START_DISTRIBUTION) {
      if (distributing) {
        sendResponse({ ok: false, error: "已有任务正在分发，请稍后再试。" });
        return false;
      }
      distributing = true;
      void runDistribution(message.payload)
        .finally(() => { distributing = false; cancelledJobIds.delete(message.payload.id); })
        .then((job): StartDistributionResponse => ({ ok: true, job }))
        .catch((error): StartDistributionResponse => ({ ok: false, error: describeError(error) }))
        .then(sendResponse);
      return true;
    }

    if (message.type === MESSAGE_TYPES.STOP_DISTRIBUTION) {
      void stopCurrentDistribution()
        .then((job): StopDistributionResponse => ({ ok: true, job }))
        .catch((error): StopDistributionResponse => ({ ok: false, error: describeError(error) }))
        .then(sendResponse);
      return true;
    }

    if (message.type === MESSAGE_TYPES.CHECK_LOGINS) {
      void checkPlatformLogins(message.payload.platforms)
        .then((results): CheckLoginsResponse => ({ ok: true, results }))
        .catch((error): CheckLoginsResponse => ({ ok: false, error: describeError(error) }))
        .then(sendResponse);
      return true;
    }

    if (message.type === MESSAGE_TYPES.CONFIRM_PLATFORM_PUBLISHED) {
      void confirmPlatformPublished(message.payload.jobId, message.payload.platform)
        .then((job): ConfirmPlatformPublishedResponse => ({ ok: true, job }))
        .catch((error): ConfirmPlatformPublishedResponse => ({ ok: false, error: describeError(error) }))
        .then(sendResponse);
      return true;
    }

    return undefined;
  });
});

async function openOptionsPage(): Promise<void> {
  const optionsUrl = browser.runtime.getURL("/options.html");
  const existingTabs = await browser.tabs.query({ url: optionsUrl });
  const existingTab = existingTabs[0];

  if (existingTab?.id) {
    await browser.tabs.update(existingTab.id, { active: true });
    if (existingTab.windowId) {
      await browser.windows.update(existingTab.windowId, { focused: true });
    }
    return;
  }

  await browser.tabs.create({ url: optionsUrl, active: true });
}

async function runDistribution(request: DistributionRequest): Promise<JobState> {
  const images = request.images?.length ? request.images : request.image ? [request.image] : [];
  const normalizedRequest: DistributionRequest = {
    ...request,
    image: images[0],
    images
  };

  if (!request.reuseExistingGroup) await saveDraft({
    text: request.text,
    image: images[0],
    images,
    selectedPlatforms: request.platforms,
    mode: "draft",
    jikeCircle: request.jikeCircle,
    updatedAt: Date.now()
  });

  let job: JobState = {
    id: request.id,
    request: normalizedRequest,
    status: "running",
    results: request.platforms.map((platform) => makeResult(platform, "queued", `${getPlatform(platform).label} 等待处理。`)),
    startedAt: Date.now()
  };

  await saveJobState(job);

  if (!request.reuseExistingGroup) await clearDistributionTabGroupId();
  let tabGroupId = request.reuseExistingGroup ? await getStoredDistributionTabGroupId() : undefined;
  let distributionWindowId = await getTabGroupWindowId(tabGroupId);
  if (tabGroupId !== undefined && distributionWindowId === undefined) tabGroupId = undefined;

  for (const platform of request.platforms) {
    if (await isJobCancelled(request.id)) return (await getJobState()) ?? job;

    const definition = getPlatform(platform);
    job = upsertResult(job, makeResult(platform, "opening", `正在打开 ${definition.label}。`, undefined, definition.composeUrl));
    await saveJobState(job);

    try {
      if (await isJobCancelled(request.id)) return (await getJobState()) ?? job;

      const tab = await browser.tabs.create({
        url: definition.composeUrl,
        active: true,
        ...(distributionWindowId !== undefined ? { windowId: distributionWindowId } : {})
      });
      if (!tab.id) throw new Error("浏览器没有返回新标签页 ID");

      tabGroupId = await addTabToDistributionGroup(tab.id, tabGroupId, true);
      distributionWindowId = tab.windowId;

      job = upsertResult(
        job,
        makeResult(platform, "opening", `${definition.label} 页面已打开，等待加载。`, tab.id, definition.composeUrl)
      );
      await saveJobState(job);

      await waitForTabComplete(tab.id, request.id);
      if (await isJobCancelled(request.id)) return (await getJobState()) ?? job;

      const payload: PlatformFillPayload = {
        platform,
        text: request.text,
        image: images[0],
        images,
        mode: request.mode,
        jikeCircle: request.jikeCircle
      };

      const response = await sendFillMessageWithRetry(tab.id, payload, request.id);
      if (await isJobCancelled(request.id)) return (await getJobState()) ?? job;

      const result = response.result;

      if (!response.ok || !result) {
        throw new Error(response.error ?? "页面脚本没有返回结果");
      }

      job = upsertResult(job, { ...result, tabId: tab.id });
      await saveJobState(job);
    } catch (error) {
      if (await isJobCancelled(request.id)) return (await getJobState()) ?? job;
      job = upsertResult(job, makeResult(platform, "failed", makePlatformFailureMessage(definition.label, error)));
      await saveJobState(job);
    }
  }

  if (await isJobCancelled(request.id)) return (await getJobState()) ?? job;

  job = {
    ...job,
    status: "complete",
    finishedAt: Date.now()
  };

  await saveJobState(job);
  return job;
}

async function stopCurrentDistribution(): Promise<JobState | undefined> {
  const job = await getJobState();
  if (!job || job.status !== "running") return job;

  cancelledJobIds.add(job.id);

  const cancelledJob: JobState = {
    ...job,
    status: "cancelled",
    results: job.results.map((result) =>
      result.status === "queued" || result.status === "opening"
        ? {
            ...result,
            status: "cancelled",
            message: `${getPlatform(result.platform).label} 已停止。`,
            at: Date.now()
          }
        : result
    ),
    finishedAt: Date.now()
  };

  await saveJobState(cancelledJob);
  return cancelledJob;
}

async function checkPlatformLogins(platforms: PlatformFillPayload["platform"][]): Promise<PlatformResult[]> {
  const results: PlatformResult[] = [];
  let tabGroupId: number | undefined;

  for (const platform of platforms) {
    const definition = getPlatform(platform);

    try {
      const tab = await browser.tabs.create({ url: definition.composeUrl, active: true });
      if (!tab.id) throw new Error("浏览器没有返回新标签页 ID");

      tabGroupId = await addTabToDistributionGroup(tab.id, tabGroupId, false);
      await waitForTabComplete(tab.id, `login-check-${platform}`);

      const response = await sendLoginCheckMessageWithRetry(tab.id, platform);
      if (!response.ok || !response.result) {
        throw new Error(response.error ?? "页面脚本没有返回登录检查结果");
      }

      results.push({ ...response.result, tabId: tab.id });
    } catch (error) {
      results.push(makeResult(platform, "manual", `${definition.label} 无法自动检查登录状态：${describeError(error)}。请打开平台页面确认。`));
    }
  }

  return results;
}

async function confirmPlatformPublished(
  jobId: string,
  platform: PlatformFillPayload["platform"]
): Promise<JobState> {
  const job = await getJobState();
  if (!job || job.id !== jobId) throw new Error("当前任务已经变化，请以最新日志为准。");
  if (job.status === "running") throw new Error("任务仍在处理中，请等待全部平台处理完成后再确认。");

  const currentResult = job.results.find((result) => result.platform === platform);
  if (!currentResult) throw new Error("当前任务里没有这个平台的结果。");
  if (currentResult.status === "published") return job;

  let currentUrl = currentResult.url;
  if (currentResult.tabId !== undefined) {
    try {
      currentUrl = (await browser.tabs.get(currentResult.tabId)).url ?? currentUrl;
    } catch {
      // The user may close the platform tab before confirming; keep the last known URL.
    }
  }

  const nextResult: PlatformResult = {
    ...currentResult,
    status: "published",
    message: `${getPlatform(platform).label} 已由你确认为发布成功。`,
    url: currentUrl,
    at: Date.now()
  };
  const nextJob = upsertResult(job, nextResult);
  await saveJobState(nextJob);
  return nextJob;
}

async function isJobCancelled(jobId: string): Promise<boolean> {
  if (cancelledJobIds.has(jobId)) return true;
  const job = await getJobState();
  return job?.id === jobId && job.status === "cancelled";
}

async function addTabToDistributionGroup(
  tabId: number,
  groupId: number | undefined,
  persistGroupId: boolean
): Promise<number | undefined> {
  const reusableGroupId = await getReusableTabGroupId(tabId, groupId);

  if (reusableGroupId !== undefined) {
    try {
      await browser.tabs.group({ groupId: reusableGroupId, tabIds: tabId });
      return reusableGroupId;
    } catch {
      // The group may have disappeared after validation. Create a replacement below.
    }
  }

  try {
    const nextGroupId = await browser.tabs.group({ tabIds: tabId });
    await browser.tabGroups.update(nextGroupId, {
      title: DISTRIBUTION_TAB_GROUP_TITLE,
      color: "yellow"
    });

    if (persistGroupId) {
      try {
        await saveDistributionTabGroupId(nextGroupId);
      } catch {
        // Grouping should still succeed if storage is temporarily unavailable.
      }
    }

    return nextGroupId;
  } catch {
    return reusableGroupId;
  }
}

async function getStoredDistributionTabGroupId(): Promise<number | undefined> {
  try {
    const result = await browser.storage.local.get(DISTRIBUTION_TAB_GROUP_STORAGE_KEY);
    const groupId = result[DISTRIBUTION_TAB_GROUP_STORAGE_KEY];
    return typeof groupId === "number" && Number.isInteger(groupId) && groupId >= 0 ? groupId : undefined;
  } catch {
    return undefined;
  }
}

async function saveDistributionTabGroupId(groupId: number): Promise<void> {
  await browser.storage.local.set({
    [DISTRIBUTION_TAB_GROUP_STORAGE_KEY]: groupId
  });
}

async function clearDistributionTabGroupId(): Promise<void> {
  try {
    await browser.storage.local.remove(DISTRIBUTION_TAB_GROUP_STORAGE_KEY);
  } catch {
    // A stale pointer is harmless because a new distribution never reads it.
  }
}

async function getReusableTabGroupId(tabId: number, groupId: number | undefined): Promise<number | undefined> {
  if (groupId === undefined) return undefined;

  try {
    const [tab, group] = await Promise.all([browser.tabs.get(tabId), browser.tabGroups.get(groupId)]);
    return tab.windowId === group.windowId ? groupId : undefined;
  } catch {
    return undefined;
  }
}

async function getTabGroupWindowId(groupId: number | undefined): Promise<number | undefined> {
  if (groupId === undefined) return undefined;

  try {
    return (await browser.tabGroups.get(groupId)).windowId;
  } catch {
    return undefined;
  }
}

async function waitForTabComplete(tabId: number, jobId: string, timeoutMs = 45_000): Promise<void> {
  const current = await browser.tabs.get(tabId);
  if (current.status === "complete") return;

  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const softReadyId = globalThis.setTimeout(() => {
      settle(resolve);
    }, 8_000);
    const timeoutId = globalThis.setTimeout(() => {
      settle(() => reject(new Error("页面加载超时")));
    }, timeoutMs);

    const cancelCheckId = globalThis.setInterval(() => {
      void isJobCancelled(jobId).then((cancelled) => {
        if (cancelled) settle(() => resolve());
      });
    }, 500);

    const updateListener: Parameters<typeof browser.tabs.onUpdated.addListener>[0] = (updatedTabId, changeInfo): void => {
      if (updatedTabId !== tabId || changeInfo.status !== "complete") return;
      settle(resolve);
    };

    const removedListener: Parameters<typeof browser.tabs.onRemoved.addListener>[0] = (removedTabId): void => {
      if (removedTabId !== tabId) return;
      settle(() => reject(new Error("标签页已关闭")));
    };

    function settle(callback: () => void): void {
      if (settled) return;
      settled = true;
      globalThis.clearTimeout(softReadyId);
      globalThis.clearTimeout(timeoutId);
      globalThis.clearInterval(cancelCheckId);
      browser.tabs.onUpdated.removeListener(updateListener);
      browser.tabs.onRemoved.removeListener(removedListener);
      callback();
    }

    browser.tabs.onUpdated.addListener(updateListener);
    browser.tabs.onRemoved.addListener(removedListener);
  });
}

async function sendLoginCheckMessageWithRetry(
  tabId: number,
  platform: PlatformFillPayload["platform"]
): Promise<CheckPlatformLoginResponse> {
  let lastError = "页面脚本未就绪";

  for (let attempt = 0; attempt < 18; attempt += 1) {
    try {
      await browser.tabs.get(tabId);
    } catch {
      return { ok: false, error: "标签页已关闭" };
    }

    try {
      return await browser.tabs.sendMessage(tabId, {
        type: MESSAGE_TYPES.CHECK_PLATFORM_LOGIN,
        payload: { platform }
      });
    } catch (error) {
      lastError = describeError(error);
      await sleep(500);
    }
  }

  return { ok: false, error: lastError };
}

async function sendFillMessageWithRetry(
  tabId: number,
  payload: PlatformFillPayload,
  jobId: string
): Promise<FillPlatformResponse> {
  let lastError = "页面脚本未就绪";

  for (let attempt = 0; attempt < 18; attempt += 1) {
    if (await isJobCancelled(jobId)) return { ok: false, error: "分发已停止" };

    try {
      const { url } = await browser.tabs.get(tabId);
      const expected = new URL(getPlatform(payload.platform).composeUrl);
      const current = url && new URL(url);
      if (!current || current.protocol !== "https:" || current.hostname !== expected.hostname) {
        return { ok: false, error: "平台页面发生跳转，已停止填写。请确认已登录后重试。" };
      }
    } catch {
      return { ok: false, error: "标签页已关闭" };
    }

    try {
      return await browser.tabs.sendMessage(tabId, {
        type: MESSAGE_TYPES.FILL_PLATFORM,
        payload
      });
    } catch (error) {
      lastError = describeError(error);
      if (!lastError.includes("Receiving end does not exist")) {
        return {ok:false, error:"无法确认填写结果，请先核对平台页面，避免重复发布。"};
      }
      await sleep(500);
    }
  }

  return { ok: false, error: lastError };
}

function upsertResult(job: JobState, result: PlatformResult): JobState {
  const nextResults = job.results.map((candidate) => (candidate.platform === result.platform ? result : candidate));
  return {
    ...job,
    results: nextResults.some((candidate) => candidate.platform === result.platform) ? nextResults : [...nextResults, result]
  };
}

function makeResult(
  platform: PlatformResult["platform"],
  status: PlatformResult["status"],
  message: string,
  tabId?: number,
  url?: string
): PlatformResult {
  return {
    platform,
    status,
    message,
    tabId,
    url,
    at: Date.now()
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => globalThis.setTimeout(resolve, ms));
}

function makePlatformFailureMessage(label: string, error: unknown): string {
  const detail = describeError(error);
  const normalized = detail.toLowerCase();

  if (detail.includes("标签页已关闭")) {
    return `${label} 没有完成：对应标签页已关闭，可稍后重试。`;
  }

  if (detail.includes("分发已停止")) {
    return `${label} 已停止。`;
  }

  if (detail.includes("页面加载超时")) {
    return `${label} 页面加载太慢，已停止处理，可稍后重试。`;
  }

  if (detail.includes("页面脚本没有返回结果") || detail.includes("页面脚本未就绪")) {
    return `${label} 页面脚本未就绪：通常是平台页面还在加载、跳转，或当前标签页不是发布页，可重试。`;
  }

  if (normalized.includes("receiving end does not exist") || normalized.includes("could not establish connection")) {
    return `${label} 页面脚本未连接，通常是页面还没准备好或平台跳转了，可重试。`;
  }

  if (detail.includes("找不到页面元素")) {
    return `${label} 页面结构变化，没找到发布框，请手动处理或反馈这个平台。`;
  }

  return `${label} 失败：${detail}`;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
