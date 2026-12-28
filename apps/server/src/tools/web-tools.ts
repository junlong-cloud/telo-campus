import type { AgentTool } from '@earendil-works/pi-agent-core';
import { resolveConfiguredSearchConnector } from '../connectors.js';
import type { WorkspaceToolContext, WorkspaceToolModule } from './types.js';

function formatBrowserElementsBrief(
  elements: Array<{
    index: number;
    ref?: string;
    tag: string;
    text: string;
    selector: string;
    href?: string;
    placeholder?: string;
    type?: string;
  }>
): string {
  if (!elements.length) return '（当前页面未识别到可见交互元素）';
  return elements
    .slice(0, 40)
    .map((el) => {
      const refId = el.ref || `e${el.index}`;
      const typeTag = el.tag === 'input' && el.type && el.type !== 'text' ? `[${el.type}]` : '';
      const hint = el.placeholder && el.placeholder !== el.text ? ` (${el.placeholder})` : '';
      return `[${refId}] <${el.tag}${typeTag}> ${el.text}${hint}`;
    })
    .join('\n');
}

function formatHumanTakeoverNote(state: {
  needsHumanTakeover?: boolean;
  humanTakeoverReason?: string | null;
}): string {
  if (!state.needsHumanTakeover) return '';
  return `\n\n【需要人工接管】${state.humanTakeoverReason || '当前页面包含登录或安全人机验证，请提醒用户在右侧浏览器画面中亲自完成操作后再继续，切勿尝试绕过验证。'}`;
}

export const webToolsModule: WorkspaceToolModule = {
  name: 'web-tools',
  build(ctx: WorkspaceToolContext): AgentTool<any>[] {
    const { appDb, browserEngine, user, projectId, emit, allowTool } = ctx;
    if (!projectId) return [];
    const tools: AgentTool<any>[] = [];

    // v0.8.0: Web Search & Embedded Real Chromium Sidebar Browser Tools
    if (browserEngine) {

      if (allowTool('web_search')) {
        tools.push({
          name: 'web_search',
          label: '联网检索',
          description: '高速联网检索公开政策、新闻、学术通知与事实信息（如「设置 → 连接器」已启用博查/Tavily 搜索连接器则自动优先走官方接口，未接入时自动走免费多引擎智能切换及相关性校验），返回标题、真实网址与摘要列表；查公开资料优先用此工具加 fetch_webpage，无需打开侧边栏浏览器。',
          parameters: {
            type: 'object',
            properties: {
              query: { type: 'string', description: '检索关键词或问题（支持 site:域名 限定官网检索）' },
              limit: { type: 'number', description: '返回结果数量上限（默认 6，最多 12）' }
            },
            required: ['query'],
            additionalProperties: false
          },
          execute: async (_id, params: { query: string; limit?: number }) => {
            try {
              const searchCfg = resolveConfiguredSearchConnector(appDb, user.tenantId, user.id);
              const res = await browserEngine.webSearch(params.query, params.limit ?? 6, searchCfg);
              if (res.results.length === 0) {
                return {
                  content: [{ type: 'text', text: res.note || `未检索到与「${params.query}」相关的公开网页结果。` }],
                  details: res
                };
              }
              const engineLabels: Record<string, string> = {
                bocha: '博查官方搜索',
                tavily: 'Tavily 官方搜索',
                baidu: '百度检索',
                sogou: '搜狗检索',
                duckduckgo: 'DuckDuckGo'
              };
              const engLabel = engineLabels[res.engine] || res.engine;
              const formatted = res.results
                .map((item, idx) => `${idx + 1}. **${item.title}**\n   链接：${item.url}\n   摘要：${item.snippet || '（无摘要）'}`)
                .join('\n\n');
              const fallbackHint = res.note ? `\n（提示：${res.note}）` : '';
              return {
                content: [
                  {
                    type: 'text',
                    text: `已通过联网检索（${engLabel}）找到 ${res.results.length} 条与「${res.query}」相关的结果：${fallbackHint}\n\n${formatted}`
                  }
                ],
                details: res
              };
            } catch (err) {
              return {
                content: [{ type: 'text', text: `联网检索失败：${err instanceof Error ? err.message : String(err)}` }],
                details: { ok: false },
                isError: true
              };
            }
          }
        });
      }

      if (allowTool('fetch_webpage')) {
        tools.push({
          name: 'fetch_webpage',
          label: '读取网页正文',
          description: '快速抓取并清洗指定 http/https 网页的正文纯文本（遇到动态 SPA 页面自动使用内置浏览器渲染）。',
          parameters: {
            type: 'object',
            properties: {
              url: { type: 'string', description: '目标网页地址（http:// 或 https://）' }
            },
            required: ['url'],
            additionalProperties: false
          },
          execute: async (_id, params: { url: string }) => {
            try {
              const pageData = await browserEngine.fetchWebpage(params.url, user.id);
              const body = pageData.content || '（页面未能提取到可读正文内容）';
              return {
                content: [
                  {
                    type: 'text',
                    text: `标题：${pageData.title}\n网址：${pageData.url}${pageData.renderedByBrowser ? '（已启用浏览器动态渲染）' : ''}\n\n${body}`
                  }
                ],
                details: pageData
              };
            } catch (err) {
              return {
                content: [{ type: 'text', text: `读取网页失败：${err instanceof Error ? err.message : String(err)}` }],
                details: { ok: false },
                isError: true
              };
            }
          }
        });
      }

      if (allowTool('browser_navigate')) {
        tools.push({
          name: 'browser_navigate',
          label: '侧边栏打开网页',
          description: '在右侧边栏内嵌真实浏览器中打开指定网址并实时截图同步给用户，返回页面标题、摘要与带 e1/e2 编号的可见交互元素清单。',
          parameters: {
            type: 'object',
            properties: {
              url: { type: 'string', description: '要访问的网页地址（http:// 或 https://）' }
            },
            required: ['url'],
            additionalProperties: false
          },
          execute: async (_id, params: { url: string }) => {
            try {
              const state = await browserEngine.open(user.id, params.url);
              emit('browser_updated', state);
              return {
                content: [
                  {
                    type: 'text',
                    text: `已在右侧浏览器打开「${state.title}」（${state.url}）。${formatHumanTakeoverNote(state)}\n\n【页面内容摘录】\n${state.textExcerpt || '（暂无纯文本）'}\n\n【可见交互元素（前 ${state.elements.length} 项，可用 ref 编号精准操控）】\n${formatBrowserElementsBrief(state.elements)}`
                  }
                ],
                details: {
                  url: state.url,
                  title: state.title,
                  elementCount: state.elements.length,
                  needsHumanTakeover: Boolean(state.needsHumanTakeover)
                }
              };
            } catch (err) {
              return {
                content: [{ type: 'text', text: `浏览器打开网页失败：${err instanceof Error ? err.message : String(err)}` }],
                details: { ok: false },
                isError: true
              };
            }
          }
        });
      }

      if (allowTool('browser_click')) {
        tools.push({
          name: 'browser_click',
          label: '点击浏览器页面元素',
          description: '点击右侧边栏浏览器当前网页中的按钮或链接（优先传入 e1/e2 短编号 ref），并实时更新画面同步给用户。',
          parameters: {
            type: 'object',
            properties: {
              ref: { type: 'string', description: '优先传入元素短编号，如 "e1"、"e2"（来自 browser_navigate / browser_read_page 返回清单）' },
              selector: { type: 'string', description: '备用 CSS 选择器' },
              text: { type: 'string', description: '备用按钮/链接可见文字' },
              x: { type: 'number', description: '可选横坐标（像素或 0~1 比例）' },
              y: { type: 'number', description: '可选纵坐标（像素或 0~1 比例）' }
            },
            additionalProperties: false
          },
          execute: async (_id, params: { ref?: string; selector?: string; text?: string; x?: number; y?: number }) => {
            try {
              const state = await browserEngine.click(user.id, params);
              emit('browser_updated', state);
              const hint = state.lastActionHint ? `${state.lastActionHint}，` : '已完成页面点击，';
              return {
                content: [
                  {
                    type: 'text',
                    text: `${hint}当前页面：「${state.title}」（${state.url}）。${formatHumanTakeoverNote(state)}\n\n【页面内容摘录】\n${state.textExcerpt || '（暂无纯文本）'}\n\n【可见交互元素（前 ${state.elements.length} 项）】\n${formatBrowserElementsBrief(state.elements)}`
                  }
                ],
                details: {
                  url: state.url,
                  title: state.title,
                  elementCount: state.elements.length,
                  lastActionHint: state.lastActionHint,
                  needsHumanTakeover: Boolean(state.needsHumanTakeover)
                }
              };
            } catch (err) {
              return {
                content: [{ type: 'text', text: `点击页面元素失败：${err instanceof Error ? err.message : String(err)}` }],
                details: { ok: false },
                isError: true
              };
            }
          }
        });
      }

      if (allowTool('browser_type')) {
        tools.push({
          name: 'browser_type',
          label: '在浏览器输入框键入内容',
          description: '向右侧边栏浏览器指定编号（ref，如 e1）或当前聚焦的输入框键入文字，并可选择按回车提交。',
          parameters: {
            type: 'object',
            properties: {
              ref: { type: 'string', description: '优先传入目标输入框元素短编号，如 "e1"、"e2"' },
              text: { type: 'string', description: '要输入的文本内容' },
              selector: { type: 'string', description: '备用目标输入框 CSS 选择器' },
              pressEnter: { type: 'boolean', description: '输入完成后是否按回车提交（默认 false）' }
            },
            required: ['text'],
            additionalProperties: false
          },
          execute: async (_id, params: { ref?: string; text: string; selector?: string; pressEnter?: boolean }) => {
            try {
              const state = await browserEngine.type(user.id, params);
              emit('browser_updated', state);
              const hint = state.lastActionHint || `已向浏览器输入内容${params.pressEnter ? '并回车提交' : ''}`;
              return {
                content: [
                  {
                    type: 'text',
                    text: `${hint}，当前页面：「${state.title}」（${state.url}）。${formatHumanTakeoverNote(state)}\n\n【页面内容摘录】\n${state.textExcerpt || '（暂无纯文本）'}\n\n【可见交互元素（前 ${state.elements.length} 项）】\n${formatBrowserElementsBrief(state.elements)}`
                  }
                ],
                details: {
                  url: state.url,
                  title: state.title,
                  lastActionHint: state.lastActionHint,
                  needsHumanTakeover: Boolean(state.needsHumanTakeover)
                }
              };
            } catch (err) {
              return {
                content: [{ type: 'text', text: `浏览器输入失败：${err instanceof Error ? err.message : String(err)}` }],
                details: { ok: false },
                isError: true
              };
            }
          }
        });
      }

      if (allowTool('browser_read_page')) {
        tools.push({
          name: 'browser_read_page',
          label: '读取浏览器当前页面',
          description: '读取右侧边栏浏览器当前已打开网页的清洗后完整主体纯文本（最多 8000 字）与带 e1/e2 编号的可见交互元素清单。',
          parameters: {
            type: 'object',
            properties: {},
            additionalProperties: false
          },
          execute: async () => {
            try {
              const page = await browserEngine.readPage(user.id);
              if (!page.active) {
                return {
                  content: [{ type: 'text', text: '右侧浏览器当前尚未打开网页，请先调用 browser_navigate 打开目标地址。' }],
                  details: page
                };
              }
              return {
                content: [
                  {
                    type: 'text',
                    text: `当前页面：「${page.title}」（${page.url}）${formatHumanTakeoverNote(page)}\n\n【页面正文】\n${page.content || '（暂无可读正文）'}\n\n【可见交互元素（前 ${page.elements.length} 项）】\n${formatBrowserElementsBrief(page.elements)}`
                  }
                ],
                details: {
                  url: page.url,
                  title: page.title,
                  contentLength: page.content.length,
                  needsHumanTakeover: Boolean(page.needsHumanTakeover)
                }
              };
            } catch (err) {
              return {
                content: [{ type: 'text', text: `读取浏览器页面失败：${err instanceof Error ? err.message : String(err)}` }],
                details: { ok: false },
                isError: true
              };
            }
          }
        });
      }
    }


    return tools;
  }
};
