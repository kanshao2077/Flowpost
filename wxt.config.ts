import { defineConfig } from "wxt";

export default defineConfig({
  modules: ["@wxt-dev/module-react"],
  manifest: {
    name: "来一发 FlowPost",
    description: "为多个社交平台准备图文。选择目标后自动填写草稿，逐个平台检查结果，支持本地保存和单独重试。",
    version: "0.1.8",
    permissions: ["storage", "tabs", "tabGroups", "unlimitedStorage"],
    host_permissions: [
      "https://x.com/*",
      "https://twitter.com/*",
      "https://www.linkedin.com/*",
      "https://web.okjike.com/*",
      "https://*.okjike.com/*",
      "https://substack.com/*",
      "https://*.substack.com/*",
      "https://creator.xiaohongshu.com/*",
      "https://creator.douyin.com/*",
      "https://channels.weixin.qq.com/*",
      "https://watcha.cn/*"
    ],
    icons: {
      "16": "icons/icon16.png",
      "32": "icons/icon32.png",
      "48": "icons/icon48.png",
      "128": "icons/icon128.png"
    },
    action: {
      default_title: "来一发",
      default_icon: {
        "16": "icons/icon16.png",
        "32": "icons/icon32.png",
        "48": "icons/icon48.png",
        "128": "icons/icon128.png"
      }
    }
  }
});
