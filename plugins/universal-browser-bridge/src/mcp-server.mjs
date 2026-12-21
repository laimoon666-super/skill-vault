#!/usr/bin/env node
/**
 * Universal Browser Bridge - Standard MCP Server (stdio)
 *
 * Works with any MCP-compatible AI Agent: Antigravity, Claude Code, Cursor,
 * Codex, Windsurf, Gemini CLI, OpenCode, etc.
 *
 * Never writes logs to stdout (reserved strictly for MCP JSON-RPC).
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { callRelay, ensureRelayRunning, getRelayHealth, HTTP_PORT, WS_PORT } from './bridge-client.mjs';

const SCREENSHOT_DIR = path.join(os.tmpdir(), 'universal-browser-bridge', 'screenshots');

const server = new McpServer({
  name: 'universal-browser-bridge',
  version: '2.1.0',
});

const profileOpt = z
  .string()
  .optional()
  .describe('可选：目标 Chrome 账号名称或 profileId（通常自动按 tabId 路由，仅跨账号 tabId 冲突时需指定）');

function withProfile(payload, profile) {
  return profile ? { ...payload, profile } : payload;
}

function jsonResult(payload) {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
  };
}

function errorResult(err) {
  const message = err instanceof Error ? err.message : String(err);
  return {
    isError: true,
    content: [{ type: 'text', text: message }],
  };
}

function buildObserveContent(payload, saveScreenshotPath) {
  const { screenshotBase64, mimeType, ...meta } = payload || {};
  const content = [];
  let savedPath = null;

  if (screenshotBase64) {
    const resolvedMime = mimeType || 'image/jpeg';
    if (saveScreenshotPath) {
      savedPath = path.resolve(saveScreenshotPath);
      fs.mkdirSync(path.dirname(savedPath), { recursive: true });
      fs.writeFileSync(savedPath, Buffer.from(screenshotBase64, 'base64'));
    }
    content.push({
      type: 'image',
      data: screenshotBase64,
      mimeType: resolvedMime,
    });
  }

  content.push({
    type: 'text',
    text: JSON.stringify(
      {
        success: true,
        ...meta,
        ...(savedPath ? { saved_screenshot_path: savedPath } : {}),
      },
      null,
      2
    ),
  });

  return { content };
}

// 1. browser_status
server.tool(
  'browser_status',
  '检查真实 Chrome 扩展连接状态、在线账号（多 Profile）清单及当前 AI 托管的紫色分组标签页清单（含 tabId、url、profileId、profileName、lastUsedAt）。',
  {},
  async () => {
    try {
      const health = await ensureRelayRunning();
      let source = 'relay';
      let tabs = Array.isArray(health.active_tabs) ? health.active_tabs : [];
      let profiles = Array.isArray(health.profiles) ? health.profiles : [];
      let warning;

      if (health.extension_connected) {
        try {
          const remote = await callRelay('list_tabs', {}, 8000);
          if (Array.isArray(remote?.tabs)) {
            tabs = remote.tabs;
            source = 'extension';
          }
          if (Array.isArray(remote?.profiles)) {
            profiles = remote.profiles;
          }
          if (Array.isArray(remote?.warnings) && remote.warnings.length > 0) {
            warning = remote.warnings.join('; ');
          }
        } catch (err) {
          warning = `list_tabs 调用失败，已回退本地缓存: ${err.message}`;
        }
      }

      return jsonResult({
        success: true,
        relay_online: true,
        ws_port: WS_PORT,
        http_port: HTTP_PORT,
        extension_connected: Boolean(health.extension_connected),
        extension_version: health.extension_version ?? null,
        profiles_count: Number.isFinite(Number(health.profiles_count)) ? Number(health.profiles_count) : profiles.length,
        profiles,
        source,
        max_tabs: health.max_tabs ?? 3,
        active_tabs_count: tabs.length,
        active_tabs: tabs,
        ...(warning ? { warning } : {}),
      });
    } catch (err) {
      return errorResult(err);
    }
  }
);

// 2. browser_open_tab
server.tool(
  'browser_open_tab',
  '在用户真实 Chrome 的紫色 AI 隔离分组中获取一个代操作页面（默认复用已有页面，只有并行需要时才传 new_tab=true）。保留用户全部已登录账号与 Cookie。多账号同时在线时请传 profile 指定目标账号。',
  {
    url: z.string().min(1).describe('目标网址，例如 "https://www.figma.com"'),
    new_tab: z.boolean().optional().describe('是否强制新建标签页。默认 false（复用已有 AI 标签页）'),
    group_title: z.string().optional().describe('紫色分组标题，默认 "🤖 AI 代操作进行中 (请勿手动干扰)"'),
    profile: z.string().optional().describe('可选（多账号同时在线时必填）：目标 Chrome 账号名称或 profileId'),
  },
  async ({ url, new_tab, group_title, profile }) => {
    try {
      const data = await callRelay('open_tab', withProfile({
        url: url.trim(),
        new_tab: new_tab === true,
        forceNew: new_tab === true,
        group_title,
      }, profile), 45000);

      const reused = Boolean(data?.reused);
      const created = data?.created === undefined ? !reused : Boolean(data.created);
      const evicted = Array.isArray(data?.evicted) ? data.evicted : [];
      return jsonResult({
        success: true,
        tabId: data?.tabId,
        url: data?.url || url,
        groupId: data?.groupId,
        windowId: data?.windowId,
        profileId: data?.profileId,
        profileName: data?.profileName,
        reused,
        created,
        deduplicated: Boolean(data?.deduplicated),
        evicted,
      });
    } catch (err) {
      return errorResult(err);
    }
  }
);

// 3. browser_navigate
server.tool(
  'browser_navigate',
  '将指定 AI 标签页导航至新网址并等待页面加载完成。',
  {
    tabId: z.number().describe('由 browser_open_tab 返回的标签页 ID'),
    url: z.string().min(1).describe('要跳转的新网址'),
    profile: profileOpt,
  },
  async ({ tabId, url, profile }) => {
    try {
      const data = await callRelay('navigate', withProfile({ tabId, url }, profile));
      return jsonResult({ success: true, tabId, url: data?.url || url });
    } catch (err) {
      return errorResult(err);
    }
  }
);

// 4. browser_click
server.tool(
  'browser_click',
  '在指定标签页中点击目标（支持 CSS 选择器、可见文本或视口 X/Y 坐标），底层使用 CDP 鼠标事件与 DOM 合成事件双重调度。',
  {
    tabId: z.number().describe('目标标签页 ID'),
    selector: z.string().optional().describe('CSS 选择器，例如 "button.submit"'),
    text: z.string().optional().describe('目标元素包含的可见文本，例如 "登录"'),
    x: z.number().optional().describe('可选视口 X 坐标'),
    y: z.number().optional().describe('可选视口 Y 坐标'),
    click_count: z.number().optional().describe('点击次数，默认 1，双击传 2'),
    profile: profileOpt,
  },
  async ({ tabId, selector, text, x, y, click_count, profile }) => {
    try {
      const data = await callRelay('click', withProfile({
        tabId,
        selector,
        text,
        x,
        y,
        clickCount: click_count || 1,
      }, profile));
      return jsonResult({ success: true, tabId, ...data });
    } catch (err) {
      return errorResult(err);
    }
  }
);

// 5. browser_type
server.tool(
  'browser_type',
  '在指定输入框输入文本，自动穿透 React/Vue 受控组件并派发 input/change 事件，可选回车提交。',
  {
    tabId: z.number().describe('目标标签页 ID'),
    selector: z.string().describe('输入框 CSS 选择器'),
    text: z.string().describe('要输入的文本内容'),
    clear: z.boolean().optional().describe('输入前是否清空原有内容，默认 true'),
    press_enter: z.boolean().optional().describe('输入完成后是否按回车键，默认 false'),
    profile: profileOpt,
  },
  async ({ tabId, selector, text, clear, press_enter, profile }) => {
    try {
      const data = await callRelay('type', withProfile({
        tabId,
        selector,
        text,
        clear: clear !== false,
        pressEnter: Boolean(press_enter),
      }, profile));
      return jsonResult({ success: true, tabId, ...data });
    } catch (err) {
      return errorResult(err);
    }
  }
);

// 6. browser_date_pick
server.tool(
  'browser_date_pick',
  '操作现代后台系统的日期/范围选择器，支持开始与结束日期点选及微时序等待。',
  {
    tabId: z.number().describe('目标标签页 ID'),
    selector: z.string().describe('日期选择器触发框 CSS 选择器'),
    start_date: z.string().describe('开始日期，如 "2026-11-01" 或 "1"'),
    end_date: z.string().optional().describe('结束日期，如 "2026-11-14" 或 "14"'),
    profile: profileOpt,
  },
  async ({ tabId, selector, start_date, end_date, profile }) => {
    try {
      const data = await callRelay('date_pick', withProfile({
        tabId,
        selector,
        startDate: start_date,
        endDate: end_date,
      }, profile));
      return jsonResult({ success: true, tabId, ...data });
    } catch (err) {
      return errorResult(err);
    }
  }
);

// 7. browser_select_option
server.tool(
  'browser_select_option',
  '操作支持搜索过滤或虚拟滚动的下拉选择器，按文本匹配并点击目标选项。',
  {
    tabId: z.number().describe('目标标签页 ID'),
    container_selector: z.string().describe('下拉选择框触发容器的 CSS 选择器'),
    option_text: z.string().describe('目标选项可见文本'),
    search_selector: z.string().optional().describe('下拉内部搜索框选择器（可选）'),
    query: z.string().optional().describe('在内部搜索框填入的关键词（可选）'),
    profile: profileOpt,
  },
  async ({ tabId, container_selector, option_text, search_selector, query, profile }) => {
    try {
      const data = await callRelay('select_option', withProfile({
        tabId,
        containerSelector: container_selector,
        optionText: option_text,
        searchSelector: search_selector,
        query,
      }, profile));
      return jsonResult({ success: true, tabId, ...data });
    } catch (err) {
      return errorResult(err);
    }
  }
);

// 8. browser_evaluate
server.tool(
  'browser_evaluate',
  '在指定标签页的真实页面上下文执行 JavaScript 表达式并通过 CDP 返回结果。',
  {
    tabId: z.number().describe('目标标签页 ID'),
    script: z.string().describe('要执行的 JavaScript 表达式或语句'),
    profile: profileOpt,
  },
  async ({ tabId, script, profile }) => {
    try {
      const data = await callRelay('evaluate', withProfile({ tabId, script }, profile));
      return jsonResult({ success: true, tabId, result: data?.result });
    } catch (err) {
      return errorResult(err);
    }
  }
);

// 9. browser_get_content
server.tool(
  'browser_get_content',
  '提取标签页内容：text（纯文本）、elements（页面所有可交互按钮/链接/输入框及其选择器）、html（DOM HTML）。',
  {
    tabId: z.number().describe('目标标签页 ID'),
    selector: z.string().optional().describe('限定 DOM 范围，默认整个页面'),
    format: z.enum(['text', 'elements', 'html']).optional().describe('返回格式，默认 "text"'),
    profile: profileOpt,
  },
  async ({ tabId, selector, format, profile }) => {
    try {
      const data = await callRelay('get_content', withProfile({
        tabId,
        selector,
        format: format || 'text',
      }, profile));
      return jsonResult({ success: true, tabId, ...data });
    } catch (err) {
      return errorResult(err);
    }
  }
);

// 10. browser_screenshot
server.tool(
  'browser_screenshot',
  '对指定标签页截图保存为本地文件，同时直接返回图像内容供多模态 Agent 视觉查看。',
  {
    tabId: z.number().describe('目标标签页 ID'),
    file_path: z.string().optional().describe('保存截图的绝对路径，不传则自动存至临时目录'),
    format: z.enum(['png', 'jpeg']).optional().describe('截图格式，默认 "png"；追求高速可传 "jpeg"'),
    quality: z.number().optional().describe('JPEG 压缩质量 (10-100)，默认 80'),
    profile: profileOpt,
  },
  async ({ tabId, file_path, format, quality, profile }) => {
    try {
      const fmt = format === 'jpeg' ? 'jpeg' : 'png';
      const data = await callRelay('screenshot', withProfile({ tabId, format: fmt, quality: quality ?? 80 }, profile));
      const ext = fmt === 'jpeg' ? 'jpg' : 'png';
      const targetPath = file_path
        ? path.resolve(file_path)
        : path.join(SCREENSHOT_DIR, `screenshot_${Date.now()}.${ext}`);
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
      fs.writeFileSync(targetPath, Buffer.from(data.base64, 'base64'));

      return {
        content: [
          {
            type: 'image',
            data: data.base64,
            mimeType: fmt === 'jpeg' ? 'image/jpeg' : 'image/png',
          },
          {
            type: 'text',
            text: JSON.stringify({
              success: true,
              tabId,
              format: fmt,
              file_path: targetPath,
              message: `截屏成功，已保存至 ${targetPath}`,
            }, null, 2),
          },
        ],
      };
    } catch (err) {
      return errorResult(err);
    }
  }
);

// 11. browser_set_hud
server.tool(
  'browser_set_hud',
  '更新页面右上角半透明悬浮指示条 (HUD) 文案，向人类用户实时展示 AI 当前正在执行的步骤。',
  {
    tabId: z.number().describe('目标标签页 ID'),
    message: z.string().describe('悬浮提示条文案，例如 "正在填写表单..."'),
    profile: profileOpt,
  },
  async ({ tabId, message, profile }) => {
    try {
      await callRelay('set_hud', withProfile({ tabId, message }, profile));
      return jsonResult({ success: true, tabId, message });
    } catch (err) {
      return errorResult(err);
    }
  }
);

// 12. browser_close_tab
server.tool(
  'browser_close_tab',
  '优雅关闭指定 AI 标签页：先 detach 调试器消除浏览器调试黄条，再关闭标签页。',
  {
    tabId: z.number().describe('目标标签页 ID'),
    profile: profileOpt,
  },
  async ({ tabId, profile }) => {
    try {
      await callRelay('close_tab', withProfile({ tabId }, profile));
      return jsonResult({ success: true, tabId, closed: true });
    } catch (err) {
      return errorResult(err);
    }
  }
);

// 13. browser_cleanup_tabs
server.tool(
  'browser_cleanup_tabs',
  '回收 AI 标签页：传 tab_id 关闭指定页；传 all=true 关闭全部；都不传则只回收空闲超时的页面。可选 profile 限定到单个账号。',
  {
    tab_id: z.number().optional().describe('要关闭的单个标签页 ID'),
    all: z.boolean().optional().describe('是否关闭全部 AI 标签页，默认 false'),
    keep_tab_id: z.number().optional().describe('需要保留的标签页 ID'),
    max_idle_ms: z.number().optional().describe('空闲回收阈值（毫秒），默认 30 分钟'),
    profile: profileOpt,
  },
  async ({ tab_id, all, keep_tab_id, max_idle_ms, profile }) => {
    try {
      if (!all && tab_id && tab_id > 0) {
        await callRelay('close_tab', withProfile({ tabId: tab_id }, profile));
        return jsonResult({ success: true, closed: [tab_id], kept: keep_tab_id ? [keep_tab_id] : [], count: 1 });
      }
      const data = await callRelay('cleanup_tabs', withProfile({
        all: all === true,
        keepTabId: keep_tab_id || 0,
        maxIdleMs: max_idle_ms || 30 * 60 * 1000,
      }, profile));
      const closed = Array.isArray(data?.closed) ? data.closed : [];
      const kept = Array.isArray(data?.kept) ? data.kept : [];
      return jsonResult({ success: true, closed, kept, count: closed.length });
    } catch (err) {
      return errorResult(err);
    }
  }
);

// 14. browser_cdp
server.tool(
  'browser_cdp',
  '向指定标签页发送底层 Chrome DevTools Protocol (CDP) 原生命令（例如 Input.dispatchMouseEvent / Input.dispatchKeyEvent / Page.printToPDF 等）。',
  {
    tabId: z.number().describe('目标标签页 ID'),
    method: z.string().min(1).describe('CDP 方法名，例如 "Input.dispatchKeyEvent"'),
    cdpParams: z.record(z.any()).optional().describe('CDP 参数对象'),
    profile: profileOpt,
  },
  async ({ tabId, method, cdpParams, profile }) => {
    try {
      const data = await callRelay('cdp', withProfile({ tabId, method, cdpParams: cdpParams || {} }, profile));
      return jsonResult({ success: true, tabId, method, result: data ?? null });
    } catch (err) {
      return errorResult(err);
    }
  }
);

// 15. browser_act (Muse-style combo batch + settle + inline observe)
server.tool(
  'browser_act',
  'Muse 级高频连招工具：一次下发多步交互（click/dblclick/hover/type/key/scroll/upload/wait/settle/navigate/evaluate），在扩展进程内连发 CDP 并经双 rAF 渲染栅栏结算后，同一回合直接内联返回带 SoM 编号的压缩 JPEG 截图与交互元素表。',
  {
    tabId: z.number().describe('目标标签页 ID'),
    steps: z
      .array(z.record(z.any()))
      .min(1)
      .max(20)
      .describe('动作列表，每步含 op（如 click/type/key/scroll/upload/wait/settle）及定位参数（ref/x/y/selector/text/value/files 等）'),
    observe: z.boolean().optional().describe('连招完成后是否返回页面观测结果，默认 true'),
    screenshot: z.boolean().optional().describe('是否返回内联 JPEG 截图，默认 true'),
    som: z.boolean().optional().describe('是否在截图上绘制 Set-of-Mark 元素编号框，默认 true'),
    max_width: z.number().optional().describe('内联截图最大宽度，默认 1280'),
    quality: z.number().optional().describe('JPEG 压缩质量 (20-98)，默认 72'),
    settle: z.boolean().optional().describe('是否等待轻量 DOM 静默 + 双 rAF 渲染栅栏，默认 true'),
    save_screenshot_path: z.string().optional().describe('可选：将本次内联截图同步落盘保存的路径'),
    profile: profileOpt,
  },
  async ({ tabId, steps, observe, screenshot, som, max_width, quality, settle, save_screenshot_path, profile }) => {
    try {
      const data = await callRelay(
        'act',
        withProfile({
          tabId,
          steps,
          observe: observe !== false,
          screenshot: screenshot !== false,
          som: som !== false,
          maxWidth: max_width ?? 1280,
          quality: quality ?? 72,
          settle: settle !== false,
          _timeoutMs: 120000,
        }, profile),
        125000
      );
      return buildObserveContent(data, save_screenshot_path);
    } catch (err) {
      return errorResult(err);
    }
  }
);

// 16. browser_observe
server.tool(
  'browser_observe',
  '快速观测当前标签页：在扩展进程内一次完成页面交互元素提取、告警捕获与带 SoM 编号的 JPEG 截图并内联返回。',
  {
    tabId: z.number().describe('目标标签页 ID'),
    screenshot: z.boolean().optional().describe('是否返回内联 JPEG 截图，默认 true'),
    som: z.boolean().optional().describe('是否绘制 SoM 编号框，默认 true'),
    max_elements: z.number().optional().describe('最多提取交互元素数量，默认 80'),
    max_width: z.number().optional().describe('内联截图最大宽度，默认 1280'),
    quality: z.number().optional().describe('JPEG 压缩质量 (20-98)，默认 72'),
    save_screenshot_path: z.string().optional().describe('可选：将观测截图同步保存至本地路径'),
    profile: profileOpt,
  },
  async ({ tabId, screenshot, som, max_elements, max_width, quality, save_screenshot_path, profile }) => {
    try {
      const data = await callRelay(
        'observe',
        withProfile({
          tabId,
          screenshot: screenshot !== false,
          som: som !== false,
          maxElements: max_elements ?? 80,
          maxWidth: max_width ?? 1280,
          quality: quality ?? 72,
        }, profile),
        45000
      );
      return buildObserveContent(data, save_screenshot_path);
    } catch (err) {
      return errorResult(err);
    }
  }
);

// 17. browser_tabs
server.tool(
  'browser_tabs',
  '列出标签页：all=false 仅列 AI 托管页；all=true 列出全部已连接 Chrome 账号的所有打开标签页（每条含 profileId/profileName 归属标注）。',
  {
    all: z.boolean().optional().describe('是否列出 Chrome 全部标签页，默认 false'),
    profile: z.string().optional().describe('可选：按 Chrome 账号名称或 profileId 筛选标签页'),
  },
  async ({ all, profile }) => {
    try {
      const data = await callRelay(all ? 'query_tabs' : 'list_tabs', withProfile({}, profile), 15000);
      return jsonResult({
        success: true,
        all: Boolean(all),
        profiles: data?.profiles || [],
        tabs: data?.tabs || [],
        ...(Array.isArray(data?.warnings) && data.warnings.length > 0 ? { warnings: data.warnings } : {}),
      });
    } catch (err) {
      return errorResult(err);
    }
  }
);

// 18. browser_attach_tab
server.tool(
  'browser_attach_tab',
  '接管用户已打开的指定 Chrome 标签页（收编进紫色 AI 分组并挂载零卡顿 HUD），可选直接返回首帧观测截图。',
  {
    tabId: z.number().describe('要接管的 Chrome 标签页 ID'),
    observe: z.boolean().optional().describe('接管后是否立即返回内联观测图与元素表，默认 true'),
    som: z.boolean().optional().describe('观测图是否带 SoM 编号，默认 true'),
    group_title: z.string().optional().describe('紫色分组标题，可选'),
    profile: profileOpt,
  },
  async ({ tabId, observe, som, group_title, profile }) => {
    try {
      const data = await callRelay(
        'attach_tab',
        withProfile({
          tabId,
          observe: observe !== false,
          som: som !== false,
          groupTitle: group_title,
          _timeoutMs: 45000,
        }, profile),
        50000
      );
      if (observe !== false && data?.screenshotBase64) {
        return buildObserveContent(data);
      }
      return jsonResult({ success: true, ...data });
    } catch (err) {
      return errorResult(err);
    }
  }
);

// 19. browser_download_media
server.tool(
  'browser_download_media',
  '携带页面登录态从指定标签页抓取图片/视频等受保护媒体 URL，并直接写入本地文件（适合保存 Flow 生成产物）。',
  {
    tabId: z.number().describe('目标标签页 ID'),
    url: z.string().min(1).describe('媒体资源 URL（如 blob: 或受登录态保护的 https: 地址）'),
    out_path: z.string().min(1).describe('本地输出文件绝对路径'),
    profile: profileOpt,
  },
  async ({ tabId, url, out_path, profile }) => {
    try {
      const data = await callRelay('fetch_media', withProfile({ tabId, url, _timeoutMs: 120000 }, profile), 125000);
      const buf = Buffer.from(data.base64 || '', 'base64');
      if (buf.length === 0) {
        throw new Error('下载到的媒体内容为空 (0 bytes)');
      }
      const targetPath = path.resolve(out_path);
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
      fs.writeFileSync(targetPath, buf);
      return jsonResult({
        success: true,
        tabId,
        out_path: targetPath,
        size: buf.length,
        contentType: data.contentType || 'application/octet-stream',
      });
    } catch (err) {
      return errorResult(err);
    }
  }
);

async function main() {
  // Non-blocking warmup so the shared relay daemon starts listening for Chrome immediately.
  ensureRelayRunning().catch((err) => {
    console.error('[universal-browser-bridge-mcp] Relay warmup warning:', err.message);
  });

  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error('[universal-browser-bridge-mcp] MCP server running on stdio');
}

main().catch((err) => {
  console.error('[universal-browser-bridge-mcp] Fatal error:', err);
  process.exit(1);
});
