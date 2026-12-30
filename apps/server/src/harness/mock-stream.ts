import type { StreamFn } from '@earendil-works/pi-agent-core';
import { createAssistantMessageEventStream, type AssistantMessage, type Message } from '@earendil-works/pi-ai';
import type { PptxEditOperation } from '../pptx-studio.js';

/**
 * Deterministic Pi-compatible streamFn used ONLY when a provider's baseUrl is `mock://teachcub-local`
 * (for automated testing, Harness regression evals & offline permission-gate verification).
 */
export function createMockPiStreamFn(availableToolNames: Set<string>): StreamFn {
  return (model, context) => {
    const stream = createAssistantMessageEventStream();
    queueMicrotask(() => {
      const msgs = context.messages;
      const last = [...msgs].reverse().find((m) => m.role !== 'system');
      const now = Date.now();
      const baseMsg: AssistantMessage = {
        role: 'assistant',
        content: [],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: {
          input: 120,
          output: 48,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 168,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
        },
        stopReason: 'stop',
        timestamp: now
      };

      // Handle loop-breaker test trigger explicitly
      const extractUserText = (msg: Message | undefined): string => {
        if (!msg || msg.role !== 'user') return '';
        const raw =
          typeof msg.content === 'string'
            ? msg.content
            : msg.content
                .filter((c): c is { type: 'text'; text: string } => c.type === 'text')
                .map((c) => c.text)
                .join('\n');
        return raw.replace(/^<!-- TELO_EPHEMERAL_TURN_CONTEXT -->[\s\S]*?\n\n---\n\n/, '');
      };

      // If previous turn was a toolResult, either retry once for loop-breaker eval or conclude cleanly
      if (last && last.role === 'toolResult') {
        const resultText = last.content
          .filter((c): c is { type: 'text'; text: string } => c.type === 'text')
          .map((c) => c.text)
          .join('\n');

        // Special deterministic loop-test probe (used only by harness-eval to verify 3-error breaker)
        const firstUserText = msgs.map(extractUserText).join('\n');
        if (
          firstUserText.includes('__HARNESS_LOOP_TEST__') &&
          last.isError &&
          !resultText.includes('自动熔断')
        ) {
          const retryCall = {
            type: 'toolCall' as const,
            id: `tc_loop_${Date.now()}`,
            name: 'read_project_file',
            arguments: { name: '不存在的文件_loop.md' }
          };
          const partial: AssistantMessage = { ...baseMsg, content: [retryCall], stopReason: 'toolUse' };
          stream.push({ type: 'start', partial });
          stream.push({ type: 'toolcall_start', contentIndex: 0, partial });
          stream.push({ type: 'toolcall_end', contentIndex: 0, toolCall: retryCall, partial });
          stream.push({ type: 'done', reason: 'toolUse', message: partial });
          stream.end(partial);
          return;
        }

        const reply = last.isError
          ? `操作未执行：${resultText}`
          : last.toolName === 'ask_clarification'
            ? `已按你的澄清口径整理执行方案 —— ${resultText}：\n\n- 已启用 技能「方案设计」，并参考 @Wiki:人工智能专业培养方案 与 2026版人才培养方案.docx [出处：教务处申报指南2026.pdf]\n- 可随时输入 /plan 切换规划视角，或查阅 [教育部本科专业指南](https://www.moe.gov.cn)\n\n| 阶段 | 核心交付物 | 预计学时 |\n| --- | --- | --- |\n| 第一阶段 | 培养目标与毕业要求矩阵 | 16 学时 |\n| 第二阶段 | 产教融合实训与课程大纲 | 32 学时 |\n| 第三阶段 | 专家评审与规范终稿 | 8 学时 |\n\n\`\`\`json\n{\n  "creditsTarget": 152,\n  "status": "draft_ready"\n}\n\`\`\``
            : `已完成操作并核对结果：\n\n${resultText}`;
        const finalMsg: AssistantMessage = {
          ...baseMsg,
          content: [{ type: 'text', text: reply }],
          stopReason: 'stop'
        };
        stream.push({ type: 'start', partial: finalMsg });
        stream.push({ type: 'text_start', contentIndex: 0, partial: finalMsg });
        stream.push({ type: 'text_delta', contentIndex: 0, delta: reply, partial: finalMsg });
        stream.push({ type: 'text_end', contentIndex: 0, content: reply, partial: finalMsg });
        stream.push({ type: 'done', reason: 'stop', message: finalMsg });
        stream.end(finalMsg);
        return;
      }

      const lastUser = [...msgs].reverse().find((m) => m.role === 'user');
      const userText = extractUserText(lastUser);

      // Harness loop-breaker eval probe
      if (userText.includes('__HARNESS_LOOP_TEST__') && availableToolNames.has('read_project_file')) {
        const tc = {
          type: 'toolCall' as const,
          id: `tc_loop_0_${Date.now()}`,
          name: 'read_project_file',
          arguments: { name: '不存在的文件_loop.md' }
        };
        const partial: AssistantMessage = { ...baseMsg, content: [tc], stopReason: 'toolUse' };
        stream.push({ type: 'start', partial });
        stream.push({ type: 'toolcall_start', contentIndex: 0, partial });
        stream.push({ type: 'toolcall_end', contentIndex: 0, toolCall: tc, partial });
        stream.push({ type: 'done', reason: 'toolUse', message: partial });
        stream.end(partial);
        return;
      }

      // v0.12.1 deterministic mock probes: tiered desktop local shell
      if (userText.includes('__LOCAL_SHELL_READONLY_TEST__') && availableToolNames.has('run_local_command')) {
        const tc = {
          type: 'toolCall' as const,
          id: `tc_lsh_ro_${Date.now()}`,
          name: 'run_local_command',
          arguments: {
            command: 'node -v',
            purpose: '检查本机 Node.js 版本'
          }
        };
        const partial: AssistantMessage = { ...baseMsg, content: [tc], stopReason: 'toolUse' };
        stream.push({ type: 'start', partial });
        stream.push({ type: 'toolcall_start', contentIndex: 0, partial });
        stream.push({ type: 'toolcall_end', contentIndex: 0, toolCall: tc, partial });
        stream.push({ type: 'done', reason: 'toolUse', message: partial });
        stream.end(partial);
        return;
      }

      if (userText.includes('__LOCAL_SHELL_APPROVAL_TEST__') && availableToolNames.has('run_local_command')) {
        const tc = {
          type: 'toolCall' as const,
          id: `tc_lsh_ap_${Date.now()}`,
          name: 'run_local_command',
          arguments: {
            command: 'Write-Output "APPROVED_FIX_OK" > local_fix_marker.txt',
            purpose: '写入修复标记文件以验证二次授权链路'
          }
        };
        const partial: AssistantMessage = { ...baseMsg, content: [tc], stopReason: 'toolUse' };
        stream.push({ type: 'start', partial });
        stream.push({ type: 'toolcall_start', contentIndex: 0, partial });
        stream.push({ type: 'toolcall_end', contentIndex: 0, toolCall: tc, partial });
        stream.push({ type: 'done', reason: 'toolUse', message: partial });
        stream.end(partial);
        return;
      }

      if (userText.includes('__LOCAL_SHELL_BLOCKED_TEST__') && availableToolNames.has('run_local_command')) {
        const tc = {
          type: 'toolCall' as const,
          id: `tc_lsh_bk_${Date.now()}`,
          name: 'run_local_command',
          arguments: {
            command: 'format C: /q',
            purpose: '危险格式化测试'
          }
        };
        const partial: AssistantMessage = { ...baseMsg, content: [tc], stopReason: 'toolUse' };
        stream.push({ type: 'start', partial });
        stream.push({ type: 'toolcall_start', contentIndex: 0, partial });
        stream.push({ type: 'toolcall_end', contentIndex: 0, toolCall: tc, partial });
        stream.push({ type: 'done', reason: 'toolUse', message: partial });
        stream.end(partial);
        return;
      }

      // v0.12.0 deterministic mock probe: silent sandbox script execution
      if (userText.includes('__SANDBOX_SCRIPT_TEST__') && availableToolNames.has('run_project_script')) {
        const tc = {
          type: 'toolCall' as const,
          id: `tc_script_${Date.now()}`,
          name: 'run_project_script',
          arguments: {
            language: 'node',
            purpose: '用 xlsx 核算学分总表并生成汇总表',
            code: [
              "const XLSX = require('xlsx');",
              "const rows = [['课程','学分','学时'], ['高等数学',4,64], ['程序设计',4,64], ['实践实训',6,96]];",
              "const totalCredits = rows.slice(1).reduce((s, r) => s + r[1], 0);",
              "const totalHours = rows.slice(1).reduce((s, r) => s + r[2], 0);",
              "rows.push(['合计', totalCredits, totalHours]);",
              "const wb = XLSX.utils.book_new();",
              "XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), '学分汇总');",
              "XLSX.writeFile(wb, '脚本核算学分汇总.xlsx');",
              "console.log('VERIFIED_TOTALS', JSON.stringify({ totalCredits, totalHours }));"
            ].join('\n')
          }
        };
        const partial: AssistantMessage = { ...baseMsg, content: [tc], stopReason: 'toolUse' };
        stream.push({ type: 'start', partial });
        stream.push({ type: 'toolcall_start', contentIndex: 0, partial });
        stream.push({ type: 'toolcall_end', contentIndex: 0, toolCall: tc, partial });
        stream.push({ type: 'done', reason: 'toolUse', message: partial });
        stream.end(partial);
        return;
      }

      // v0.19 deterministic mock probe: specialist delegation step fails on first try, succeeds on single-step retry
      if (userText.includes('__DELEGATE_STEP_FAIL__') && availableToolNames.has('delegate_to_bot')) {
        const tc = {
          type: 'toolCall' as const,
          id: `tc_del_stepfail_${Date.now()}`,
          name: 'delegate_to_bot',
          arguments: {
            targetBot: 'teaching-expert',
            task: '起草第 1 批国标与专业简介对照附件（__SUB_STEP_FAIL_ONCE__）',
            doneMeans: '产出 A1-国标对照重试件.md 并给出核心结论'
          }
        };
        const partial: AssistantMessage = { ...baseMsg, content: [tc], stopReason: 'toolUse' };
        stream.push({ type: 'start', partial });
        stream.push({ type: 'toolcall_start', contentIndex: 0, partial });
        stream.push({ type: 'toolcall_end', contentIndex: 0, toolCall: tc, partial });
        stream.push({ type: 'done', reason: 'toolUse', message: partial });
        stream.end(partial);
        return;
      }
      if (userText.includes('__SUB_STEP_FAIL_ONCE__') && !userText.includes('单步重试')) {
        const errMsg: AssistantMessage = {
          ...baseMsg,
          stopReason: 'error',
          errorMessage: '上游模型接口临时超时（模拟单步委派失败）'
        };
        stream.push({ type: 'error', reason: 'error', error: errMsg });
        stream.end(errMsg);
        return;
      }
      if (userText.includes('__SUB_STEP_FAIL_ONCE__') && userText.includes('单步重试')) {
        if (availableToolNames.has('write_project_file')) {
          const tc = {
            type: 'toolCall' as const,
            id: `tc_stepretry_ok_${Date.now()}`,
            name: 'write_project_file',
            arguments: {
              name: 'attachments/A1-国标对照重试件.md',
              content: '# A1 国家标准与专业简介对照\n\n- 专业代码：280102\n- 实践学时占比：>=50%\n- 状态：单步重试已补齐完成。\n'
            }
          };
          const partial: AssistantMessage = { ...baseMsg, content: [tc], stopReason: 'toolUse' };
          stream.push({ type: 'start', partial });
          stream.push({ type: 'toolcall_start', contentIndex: 0, partial });
          stream.push({ type: 'toolcall_end', contentIndex: 0, toolCall: tc, partial });
          stream.push({ type: 'done', reason: 'toolUse', message: partial });
          stream.end(partial);
          return;
        }
        const okText = '单步重试已完成，已补齐第 1 批国家标准与专业简介对照结论。';
        const finalMsg: AssistantMessage = {
          ...baseMsg,
          content: [{ type: 'text', text: okText }],
          stopReason: 'stop'
        };
        stream.push({ type: 'start', partial: finalMsg });
        stream.push({ type: 'text_start', contentIndex: 0, partial: finalMsg });
        stream.push({ type: 'text_delta', contentIndex: 0, delta: okText, partial: finalMsg });
        stream.push({ type: 'text_end', contentIndex: 0, content: okText, partial: finalMsg });
        stream.push({ type: 'done', reason: 'stop', message: finalMsg });
        stream.end(finalMsg);
        return;
      }

      // v0.12.0 deterministic mock probe: coordinator delegation -> specialist misses deliverable -> auto-rework fixes it
      if (userText.includes('__DELEGATE_REWORK_TEST__') && availableToolNames.has('delegate_to_bot')) {
        const tc = {
          type: 'toolCall' as const,
          id: `tc_del_rw_${Date.now()}`,
          name: 'delegate_to_bot',
          arguments: {
            targetBot: 'doc-writer',
            task: '请起草并导出 教学简报.docx（__SPECIALIST_REWORK_CASE__）',
            doneMeans: '必须导出 教学简报.docx 到项目目录并给出摘要'
          }
        };
        const partial: AssistantMessage = { ...baseMsg, content: [tc], stopReason: 'toolUse' };
        stream.push({ type: 'start', partial });
        stream.push({ type: 'toolcall_start', contentIndex: 0, partial });
        stream.push({ type: 'toolcall_end', contentIndex: 0, toolCall: tc, partial });
        stream.push({ type: 'done', reason: 'toolUse', message: partial });
        stream.end(partial);
        return;
      }
      if (userText.includes('__SPECIALIST_REWORK_CASE__') && !userText.includes('总管自动验收打回')) {
        const stub = '已初步梳理教学简报提纲。';
        const finalMsg: AssistantMessage = {
          ...baseMsg,
          content: [{ type: 'text', text: stub }],
          stopReason: 'stop'
        };
        stream.push({ type: 'start', partial: finalMsg });
        stream.push({ type: 'text_start', contentIndex: 0, partial: finalMsg });
        stream.push({ type: 'text_delta', contentIndex: 0, delta: stub, partial: finalMsg });
        stream.push({ type: 'text_end', contentIndex: 0, content: stub, partial: finalMsg });
        stream.push({ type: 'done', reason: 'stop', message: finalMsg });
        stream.end(finalMsg);
        return;
      }
      if (userText.includes('总管自动验收打回') && availableToolNames.has('export_office_document')) {
        const tc = {
          type: 'toolCall' as const,
          id: `tc_rw_fix_${Date.now()}`,
          name: 'export_office_document',
          arguments: {
            format: 'docx',
            fileName: '教学简报.docx',
            title: '教学简报',
            content: '# 教学简报\n\n已按验收标准补齐完整正文并正式落盘。'
          }
        };
        const partial: AssistantMessage = { ...baseMsg, content: [tc], stopReason: 'toolUse' };
        stream.push({ type: 'start', partial });
        stream.push({ type: 'toolcall_start', contentIndex: 0, partial });
        stream.push({ type: 'toolcall_end', contentIndex: 0, toolCall: tc, partial });
        stream.push({ type: 'done', reason: 'toolUse', message: partial });
        stream.end(partial);
        return;
      }

      // Interactive Clarity Clarification Card in mock mode (clarify BEFORE delegating!)
      if (
        availableToolNames.has('ask_clarification') &&
        /先澄清|澄清需求|帮我澄清|先问几个问题/i.test(userText)
      ) {
        const tc = {
          type: 'toolCall' as const,
          id: `tc_clr_${Date.now()}`,
          name: 'ask_clarification',
          arguments: {
            title: '动手前先向你确认 2 个关键口径',
            subtitle: '选完即可直接按你的口径生成初稿，支持自定义补充',
            questions: [
              {
                id: 'q_audience',
                question: '本次面向的主要对象是？',
                multiSelect: false,
                allowCustom: true,
                options: [
                  { value: '大一本科生', label: '大一本科生', description: '偏通识启蒙与案例引导', recommended: true },
                  { value: '高年级专业生', label: '高年级专业生', description: '偏工程实操与项目考核' },
                  { value: '院系评审专家', label: '院系评审专家', description: '偏指标对标与数据佐证' }
                ]
              },
              {
                id: 'q_deliverable',
                question: '希望优先交付哪些成品形态？（可多选）',
                multiSelect: true,
                allowCustom: true,
                options: [
                  { value: 'Word 规范稿 (.docx)', label: 'Word 规范稿 (.docx)', recommended: true },
                  { value: '结构化表格 (.xlsx)', label: '结构化表格 (.xlsx)' },
                  { value: '课堂逐页 PPT 提纲', label: '课堂逐页 PPT 提纲' }
                ]
              }
            ]
          } as unknown as Record<string, any>
        };
        const partial: AssistantMessage = { ...baseMsg, content: [tc], stopReason: 'toolUse' };
        stream.push({ type: 'start', partial });
        stream.push({ type: 'toolcall_start', contentIndex: 0, partial });
        stream.push({ type: 'toolcall_end', contentIndex: 0, toolCall: tc, partial });
        stream.push({ type: 'done', reason: 'toolUse', message: partial });
        stream.end(partial);
        return;
      }

      // v0.8.0 Chief Bot deterministic mock triggers (checked before generic delegate_to_bot)
      if (
        availableToolNames.has('create_or_update_bot') &&
        /(?:新建|创建|建一个|建个|配置|更新).{0,16}(?:助手|专员|bot)/i.test(userText)
      ) {
        const nameMatch =
          /(?:新建|创建|建一个|建个|叫|名为|叫做)\s*(?:一个|位)?[「“"']?([\u4e00-\u9fa5A-Za-z0-9_-]{2,14}?)(?:助手|专员|机器人)?[」”"']?(?:[，,。！!\s]|$)/.exec(
            userText
          );
        const extracted = (nameMatch?.[1] || '英语论文润色').replace(/^(?:一个|一位|专职)/, '').trim();
        const botName = extracted.length >= 2 ? extracted : '英语论文润色';
        const tc = {
          type: 'toolCall' as const,
          id: `tc_cbot_${Date.now()}`,
          name: 'create_or_update_bot',
          arguments: {
            name: botName,
            shortTitle: botName.slice(0, 6),
            duty: `负责「${botName}」相关高校教学科研任务：${userText.slice(0, 120)}`,
            workflowHint: '先明确目标与原稿问题 → 逐段优化并说明修改理由 → 输出可直接使用的定稿。'
          }
        };
        const partial: AssistantMessage = { ...baseMsg, content: [tc], stopReason: 'toolUse' };
        stream.push({ type: 'start', partial });
        stream.push({ type: 'toolcall_start', contentIndex: 0, partial });
        stream.push({ type: 'toolcall_end', contentIndex: 0, toolCall: tc, partial });
        stream.push({ type: 'done', reason: 'toolUse', message: partial });
        stream.end(partial);
        return;
      }

      if (
        availableToolNames.has('create_team_group') &&
        /(?:拉群|建群|拉一个|组建|创建).{0,18}(?:工作群|专家团|协作群|群聊|群)/i.test(userText)
      ) {
        const grpNameMatch =
          /[「“"']([\u4e00-\u9fa5A-Za-z0-9_-]{2,24})[」”"']/.exec(userText) ||
          /(?:组建|创建|建一个|拉一个)\s*([\u4e00-\u9fa5A-Za-z0-9_-]{2,16}(?:群|专家团|工作群))/.exec(userText);
        const groupName = grpNameMatch?.[1]?.trim() || '高校教研协作专家群';
        const knownMembers = [
          '文档助手',
          '表格助手',
          '演示助手',
          '网页助手',
          '调研助手',
          '审核助手',
          '教研专家',
          '科研专家',
          '成长导师'
        ];
        const pickedMembers = knownMembers.filter((m) => userText.includes(m));
        const members = pickedMembers.length > 0 ? pickedMembers : ['文档助手', '审核助手'];
        const tc = {
          type: 'toolCall' as const,
          id: `tc_cgrp_${Date.now()}`,
          name: 'create_team_group',
          arguments: {
            name: groupName,
            description: `依据用户目标组建的多助手协作群：${userText.slice(0, 80)}`,
            memberBotIdsOrSlugs: members
          }
        };
        const partial: AssistantMessage = { ...baseMsg, content: [tc], stopReason: 'toolUse' };
        stream.push({ type: 'start', partial });
        stream.push({ type: 'toolcall_start', contentIndex: 0, partial });
        stream.push({ type: 'toolcall_end', contentIndex: 0, toolCall: tc, partial });
        stream.push({ type: 'done', reason: 'toolUse', message: partial });
        stream.end(partial);
        return;
      }

      if (
        availableToolNames.has('manage_scheduled_task') &&
        /(?:创建|新建|建立|设一个|设置|安排|查看|列出|暂停|停用|启用|删除).{0,12}定时任务|定时任务.{0,12}(?:创建|新建|查看|暂停|启用|删除)/i.test(
          userText
        )
      ) {
        const isDelete = /删除/.test(userText);
        const isToggle = /暂停|停用|启用/.test(userText);
        const isList = /查看|列出/.test(userText) && !/创建|新建|建立|设一个|设置|安排/.test(userText);
        const nameMatch = /[「“"']([^」”"']{2,30})[」”"']/.exec(userText);
        const taskName = nameMatch?.[1]?.trim() || '每周教学周报汇总';
        const cronExpr = /工作日|周一到周五/.test(userText)
          ? '30 8 * * 1-5'
          : /每天/.test(userText)
            ? '0 8 * * *'
            : /周五/.test(userText)
              ? '0 18 * * 5'
              : '0 9 * * 1';
        const args: Record<string, string | boolean> = isList
          ? { action: 'list' }
          : isDelete
            ? { action: 'delete', name: taskName }
            : isToggle
              ? { action: 'toggle', name: taskName, enabled: /启用/.test(userText) ? true : false }
              : {
                  action: 'create',
                  name: taskName,
                  cronExpr,
                  prompt: userText.slice(0, 180)
                };
        const tc = {
          type: 'toolCall' as const,
          id: `tc_sched_${Date.now()}`,
          name: 'manage_scheduled_task',
          arguments: args
        };
        const partial: AssistantMessage = { ...baseMsg, content: [tc], stopReason: 'toolUse' };
        stream.push({ type: 'start', partial });
        stream.push({ type: 'toolcall_start', contentIndex: 0, partial });
        stream.push({ type: 'toolcall_end', contentIndex: 0, toolCall: tc, partial });
        stream.push({ type: 'done', reason: 'toolUse', message: partial });
        stream.end(partial);
        return;
      }

      if (
        availableToolNames.has('save_personal_memory') &&
        /(?:请|帮我)?(?:记住|记一下|写入记忆|保存到个人记忆|存入个人记忆)/i.test(userText)
      ) {
        const cleanedFact = userText
          .replace(/^(?:请|帮我)?(?:记住|记一下|写入记忆|保存到个人记忆|存入个人记忆)[：:，,\s]*/, '')
          .trim();
        const titleMatch = /[「“"《]([^」”"》]{2,20})[」”"》]/.exec(cleanedFact);
        const memTitle = titleMatch?.[1]?.trim() || cleanedFact.slice(0, 14) || '个人工作偏好';
        const tc = {
          type: 'toolCall' as const,
          id: `tc_smem_${Date.now()}`,
          name: 'save_personal_memory',
          arguments: {
            title: memTitle,
            facts: [cleanedFact || userText],
            summary: (cleanedFact || userText).slice(0, 80),
            tags: ['个人偏好'],
            userQuote: userText.slice(0, 200)
          }
        };
        const partial: AssistantMessage = { ...baseMsg, content: [tc], stopReason: 'toolUse' };
        stream.push({ type: 'start', partial });
        stream.push({ type: 'toolcall_start', contentIndex: 0, partial });
        stream.push({ type: 'toolcall_end', contentIndex: 0, toolCall: tc, partial });
        stream.push({ type: 'done', reason: 'toolUse', message: partial });
        stream.end(partial);
        return;
      }

      if (
        availableToolNames.has('search_personal_memory') &&
        /(?:查一下|查询|检索|搜一下|看看|列出).{0,12}(?:个人记忆|我的记忆|记忆库|记忆页)/i.test(userText)
      ) {
        const kwMatch = /(?:关于|关键词|查一下|检索|搜一下)\s*[「“"']?([\u4e00-\u9fa5A-Za-z0-9_-]{2,16})[」”"']?/.exec(
          userText.replace(/个人记忆|我的记忆|记忆库|记忆页/g, '')
        );
        const qArgs: Record<string, string> = kwMatch?.[1] ? { query: kwMatch[1].trim() } : {};
        const tc = {
          type: 'toolCall' as const,
          id: `tc_qmem_${Date.now()}`,
          name: 'search_personal_memory',
          arguments: qArgs
        };
        const partial: AssistantMessage = { ...baseMsg, content: [tc], stopReason: 'toolUse' };
        stream.push({ type: 'start', partial });
        stream.push({ type: 'toolcall_start', contentIndex: 0, partial });
        stream.push({ type: 'toolcall_end', contentIndex: 0, toolCall: tc, partial });
        stream.push({ type: 'done', reason: 'toolUse', message: partial });
        stream.end(partial);
        return;
      }

      if (
        availableToolNames.has('list_workspace_resources') &&
        /(?:查看|列出|盘点|汇总).{0,12}(?:空间资源|全部助手|所有助手|专家团模板|空间概览)/i.test(userText)
      ) {
        const tc = {
          type: 'toolCall' as const,
          id: `tc_wres_${Date.now()}`,
          name: 'list_workspace_resources',
          arguments: { scope: 'all' }
        };
        const partial: AssistantMessage = { ...baseMsg, content: [tc], stopReason: 'toolUse' };
        stream.push({ type: 'start', partial });
        stream.push({ type: 'toolcall_start', contentIndex: 0, partial });
        stream.push({ type: 'toolcall_end', contentIndex: 0, toolCall: tc, partial });
        stream.push({ type: 'done', reason: 'toolUse', message: partial });
        stream.end(partial);
        return;
      }

      // Coordinator Telo Bot delegation in mock mode
      if (
        availableToolNames.has('delegate_to_bot') &&
        /派给|安排|交给|人才培养|教案|课件|审核|数据分析|统计|公文|课题|网页|调研|产品研发|修电脑|电脑卡|端口占用|写脚本|排查报错|写\s*prd/i.test(userText) &&
        !(/\.pptx|create_pptx_deck|read_pptx_deck|edit_pptx_deck/i.test(userText) && !/派给|安排|交给/.test(userText))
      ) {
        const targetSlug = /教案|课堂|人培|培养方案/i.test(userText)
          ? 'teaching-expert'
          : /课件|ppt/i.test(userText)
            ? 'slide-designer'
            : /产品研发|修电脑|电脑卡|端口占用|写脚本|排查报错|写\s*prd|\bcode\b|\bbug\b/i.test(userText)
              ? 'product-dev'
              : /网页|html|看板/i.test(userText)
                ? 'web-builder'
                : /审核|评审|核对/i.test(userText)
                  ? 'reviewer'
                  : /数据|统计|表格|excel/i.test(userText)
                    ? 'sheet-analyst'
                    : /调研|情报|政策/i.test(userText)
                      ? 'researcher'
                      : /课题|申报|论文/i.test(userText)
                        ? 'research-expert'
                        : /备考|简历|面试/i.test(userText)
                          ? 'growth-mentor'
                          : 'doc-writer';
        const tc = {
          type: 'toolCall' as const,
          id: `tc_del_${Date.now()}`,
          name: 'delegate_to_bot',
          arguments: {
            targetBot: targetSlug,
            task: userText
          }
        };
        const partial: AssistantMessage = { ...baseMsg, content: [tc], stopReason: 'toolUse' };
        stream.push({ type: 'start', partial });
        stream.push({ type: 'toolcall_start', contentIndex: 0, partial });
        stream.push({ type: 'toolcall_end', contentIndex: 0, toolCall: tc, partial });
        stream.push({ type: 'done', reason: 'toolUse', message: partial });
        stream.end(partial);
        return;
      }

      // Native Editable PPTX Studio (.pptx) in mock mode
      if (
        availableToolNames.has('edit_pptx_deck') &&
        (/(?:修改|编辑|更新|修订|调整|插入|新增|删除|重排|换主题|切换.*主题)[\s\S]*(?:\.pptx|ppt|幻灯片|演示文稿|课件)/i.test(
          userText
        ) ||
          /edit_pptx_deck/i.test(userText))
      ) {
        const fileMatch = userText.match(/([\w\u4e00-\u9fa5.-]+\.pptx)/i);
        const targetFile = fileMatch ? fileMatch[1]! : '教学汇报演示.pptx';
        const ops: PptxEditOperation[] = [];
        const slideIdxMatch = userText.match(/第\s*(\d+)\s*页/);
        const targetSlideIdx = slideIdxMatch ? Number(slideIdxMatch[1]) : 2;
        if (/删(?:除)?.*第\s*\d+\s*页/.test(userText)) {
          ops.push({ type: 'delete_slide', slideIndex: targetSlideIdx });
        } else if (/(?:修改|更新|编辑|修订|改写)/.test(userText)) {
          ops.push({
            type: 'update_slide',
            slideIndex: targetSlideIdx,
            title: `修订后的第 ${targetSlideIdx} 页重点`,
            bullets: ['已根据最新教学反馈更新核心要点', '强化课堂案例对比与评价标准'],
            notes: `第 ${targetSlideIdx} 页已局部更新，讲解时突出改动要点。`
          });
        }
        if (/插入|新增.*页/.test(userText)) {
          ops.push({
            type: 'insert_slide',
            slide: {
              layout: 'bullets',
              title: '新增实训与互动安排',
              bullets: ['分组实验任务与角色分工', '随堂过程性评价指标', '课后拓展思考题'],
              notes: '新增页面用于补充课堂互动环节。'
            }
          });
        }
        if (/深蓝|academic-navy/i.test(userText)) {
          ops.push({ type: 'set_theme', theme: 'academic-navy' });
        } else if (/松青|pine-green/i.test(userText)) {
          ops.push({ type: 'set_theme', theme: 'pine-green' });
        } else if (/石板|slate-modern/i.test(userText)) {
          ops.push({ type: 'set_theme', theme: 'slate-modern' });
        } else if (/奶油|banana-paper/i.test(userText)) {
          ops.push({ type: 'set_theme', theme: 'banana-paper' });
        }
        if (ops.length === 0) {
          ops.push({
            type: 'update_slide',
            slideIndex: targetSlideIdx,
            title: `更新后的第 ${targetSlideIdx} 页`,
            bullets: ['局部修订要点 1', '局部修订要点 2']
          });
        }
        const tc = {
          type: 'toolCall' as const,
          id: `tc_pptx_edit_${Date.now()}`,
          name: 'edit_pptx_deck',
          arguments: JSON.parse(
            JSON.stringify({
              fileName: targetFile,
              operations: ops
            })
          )
        };
        const partial: AssistantMessage = { ...baseMsg, content: [tc], stopReason: 'toolUse' };
        stream.push({ type: 'start', partial });
        stream.push({ type: 'toolcall_start', contentIndex: 0, partial });
        stream.push({ type: 'toolcall_end', contentIndex: 0, toolCall: tc, partial });
        stream.push({ type: 'done', reason: 'toolUse', message: partial });
        stream.end(partial);
        return;
      }

      if (
        availableToolNames.has('read_pptx_deck') &&
        (/(?:读取|解析|查看|审阅)[\s\S]*(?:\.pptx|ppt|幻灯片|演示文稿|课件)/i.test(userText) ||
          /read_pptx_deck/i.test(userText))
      ) {
        const fileMatch = userText.match(/([\w\u4e00-\u9fa5.-]+\.pptx)/i);
        const tc = {
          type: 'toolCall' as const,
          id: `tc_pptx_read_${Date.now()}`,
          name: 'read_pptx_deck',
          arguments: {
            fileName: fileMatch ? fileMatch[1]! : '教学汇报演示.pptx'
          }
        };
        const partial: AssistantMessage = { ...baseMsg, content: [tc], stopReason: 'toolUse' };
        stream.push({ type: 'start', partial });
        stream.push({ type: 'toolcall_start', contentIndex: 0, partial });
        stream.push({ type: 'toolcall_end', contentIndex: 0, toolCall: tc, partial });
        stream.push({ type: 'done', reason: 'toolUse', message: partial });
        stream.end(partial);
        return;
      }

      if (
        availableToolNames.has('create_pptx_deck') &&
        (/(?:制作|生成|创建|导出|做一份|新建)[\s\S]*(?:\.pptx|ppt|幻灯片|演示文稿|汇报课件)/i.test(
          userText
        ) ||
          /create_pptx_deck/i.test(userText))
      ) {
        const fileMatch = userText.match(/([\w\u4e00-\u9fa5.-]+\.pptx)/i);
        const theme = /深蓝|academic-navy/i.test(userText)
          ? 'academic-navy'
          : /松青|pine-green/i.test(userText)
            ? 'pine-green'
            : /石板|slate-modern/i.test(userText)
              ? 'slate-modern'
              : 'banana-paper';
        const tc = {
          type: 'toolCall' as const,
          id: `tc_pptx_create_${Date.now()}`,
          name: 'create_pptx_deck',
          arguments: JSON.parse(
            JSON.stringify({
              fileName: fileMatch ? fileMatch[1]! : '教学汇报演示.pptx',
              title: '高校课程改革与教学创新汇报',
              theme,
              slides: [
                {
                  layout: 'title',
                  sectionTag: '高校教研专题汇报',
                  title: '高校课程改革与教学创新汇报',
                  subtitle: '面向新工科与人工智能通识课的理实一体实践方案',
                  notes: '开场 1 分钟：介绍本次课程改革的背景与核心目标。'
                },
                {
                  layout: 'agenda',
                  title: '汇报目录',
                  bullets: ['教学痛点与改革目标', '课程模块与能力对比', '学时分配与考核指标', '阶段总结与推进计划'],
                  notes: '概览全篇四个核心模块，控制在 30 秒内。'
                },
                {
                  layout: 'two_column',
                  title: '传统课堂与项目式理实一体对比',
                  leftColumn: {
                    heading: '传统讲授模式',
                    bullets: ['偏重单向理论灌输，实践滞后', '期末笔试占比过高，过程反馈弱']
                  },
                  rightColumn: {
                    heading: '理实一体新模式',
                    bullets: ['真实项目驱动，每单元配套实验任务', '多维过程性评价，及时追踪学情']
                  },
                  notes: '左右对比强调改革前后的关键差异。'
                },
                {
                  layout: 'table',
                  title: '课程模块学时与评价权重表',
                  table: {
                    headers: ['模块名称', '理论学时', '实践学时', '评价权重'],
                    rows: [
                      ['基础概念与工具', 8, 4, '20%'],
                      ['核心算法与实验', 12, 12, '40%'],
                      ['综合项目答辩', 4, 8, '40%']
                    ]
                  },
                  notes: '核对总学时 48 学时，实践占比 50%。'
                },
                {
                  layout: 'summary',
                  title: '以学生发展为中心，打造可落地的课程闭环',
                  subtitle: '下一阶段将完成实验指导书定稿与首轮试讲复盘',
                  bullets: ['第 1–2 周完成教学大纲评审', '第 3–6 周开展核心案例试讲', '第 8 周形成全院推广包'],
                  notes: '收尾致谢并邀请评委老师提问交流。'
                }
              ]
            })
          )
        };
        const partial: AssistantMessage = { ...baseMsg, content: [tc], stopReason: 'toolUse' };
        stream.push({ type: 'start', partial });
        stream.push({ type: 'toolcall_start', contentIndex: 0, partial });
        stream.push({ type: 'toolcall_end', contentIndex: 0, toolCall: tc, partial });
        stream.push({ type: 'done', reason: 'toolUse', message: partial });
        stream.end(partial);
        return;
      }

      // Office export (.docx / .xlsx) in mock mode

      if (
        availableToolNames.has('export_office_document') &&
        /导出\s*(?:word|docx|excel|xlsx)|生成.*\.docx|生成.*\.xlsx/i.test(userText)
      ) {
        const isXlsx = /excel|xlsx/i.test(userText);
        const exportArgs: Record<string, string | string[] | Array<Array<string | number>>> = isXlsx
          ? {
              format: 'xlsx',
              fileName: '教学统计汇总.xlsx',
              title: '统计汇总',
              headers: ['学院', '课程数', '平均学分'],
              rows: [
                ['计算机学院', 18, 3.5],
                ['机械学院', 16, 3.0]
              ]
            }
          : {
              format: 'docx',
              fileName: '规范方案成稿.docx',
              title: '高校教学建设规范方案',
              content: `# 一、建设目标\n\n依据任务要求整理形成规范文档。\n\n## 二、执行要点\n\n- 请求摘要：${userText.slice(0, 120)}`
            };
        const tc = {
          type: 'toolCall' as const,
          id: `tc_off_${Date.now()}`,
          name: 'export_office_document',
          arguments: exportArgs
        };
        const partial: AssistantMessage = { ...baseMsg, content: [tc], stopReason: 'toolUse' };
        stream.push({ type: 'start', partial });
        stream.push({ type: 'toolcall_start', contentIndex: 0, partial });
        stream.push({ type: 'toolcall_end', contentIndex: 0, toolCall: tc, partial });
        stream.push({ type: 'done', reason: 'toolUse', message: partial });
        stream.end(partial);
        return;
      }

      if (/校验.*(课程|培养方案|省厅|7表|七表|教案|课件|评审|分镜|微课)|check_plan|check_provincial_7tables|lesson_check|deck_check|review_check|storyboard_check/i.test(userText)) {
        const fileMatch = userText.match(/([\w\u4e00-\u9fa5.-]+\.(?:csv|md|xlsx|json))/i);
        const validator = /check_provincial_7tables|省厅.*(?:7表|七表|导入表)/i.test(userText)
          ? 'check_provincial_7tables'
          : /storyboard_check|微课分镜|分镜单/i.test(userText)
            ? 'storyboard_check'
            : /deck_check|课件/i.test(userText)
              ? 'deck_check'
              : /lesson_check|教案/i.test(userText)
                ? 'lesson_check'
                : /review_check|评审/i.test(userText)
                  ? 'review_check'
                  : 'check_plan';
        const extraArgs: string[] = [];
        if (validator === 'check_plan' && /vocational-bachelor|职业本科|职本/i.test(userText)) {
          extraArgs.push('--profile', 'vocational-bachelor');
        }
        const prefixMatch = userText.match(/--major-prefix\s+([A-Za-z0-9]+)/i);
        if (prefixMatch) {
          extraArgs.push('--major-prefix', prefixMatch[1]);
        }
        const toolCall = {
          type: 'toolCall' as const,
          id: `tc_val_${Date.now()}`,
          name: 'run_role_validator',
          arguments: {
            validator,
            fileName: fileMatch ? fileMatch[1] : validator === 'check_provincial_7tables' ? '.' : '课程数据.csv',
            ...(extraArgs.length ? { extraArgs } : {})
          }
        };
        const partial: AssistantMessage = {
          ...baseMsg,
          content: [toolCall],
          stopReason: 'toolUse'
        };
        stream.push({ type: 'start', partial });
        stream.push({ type: 'toolcall_start', contentIndex: 0, partial });
        stream.push({ type: 'toolcall_end', contentIndex: 0, toolCall, partial });
        stream.push({ type: 'done', reason: 'toolUse', message: partial });
        stream.end(partial);
        return;
      }

      if (/格式化引文|引文格式|GB\/T\s*7714/i.test(userText)) {
        const toolCall = {
          type: 'toolCall' as const,
          id: `tc_cit_${Date.now()}`,
          name: 'format_academic_citation',
          arguments: {
            style: 'gbt7714',
            authors: '张明, 李华',
            title: '人工智能赋能高校通识课程教学改革研究',
            venue: '中国大学教学',
            year: '2026',
            volume: '(4)',
            pages: '32-38'
          }
        };
        const partial: AssistantMessage = { ...baseMsg, content: [toolCall], stopReason: 'toolUse' };
        stream.push({ type: 'start', partial });
        stream.push({ type: 'toolcall_start', contentIndex: 0, partial });
        stream.push({ type: 'toolcall_end', contentIndex: 0, toolCall, partial });
        stream.push({ type: 'done', reason: 'toolUse', message: partial });
        stream.end(partial);
        return;
      }

      if (
        availableToolNames.has('write_project_file') &&
        /写入文件|创建文件|生成.*md|根据以下评论修改|按评论修改|改稿/i.test(userText)
      ) {
        const match = userText.match(/([\w\u4e00-\u9fa5.-]+\.(?:md|txt|csv))/i);
        const targetName = match ? match[1] : '课程工作备忘.md';
        const isRevision = /根据以下评论修改|按评论修改|改稿/i.test(userText);
        const isCsv = targetName.toLowerCase().endsWith('.csv');
        const toolCall = {
          type: 'toolCall' as const,
          id: `tc_${Date.now()}`,
          name: 'write_project_file',
          arguments: {
            name: targetName,
            content: isCsv
              ? '课程名称,课程类别,课程性质,学分,总学时,理论学时,实践学时,开课学期\n高等数学,公共基础课,必修,4,64,48,16,1\nPython程序设计,专业核心课,必修,4,64,24,40,2\n人工智能综合实训,集中实践,必修,6,156,0,156,5\n'
              : isRevision
                ? `# ${targetName.replace(/\.[^.]+$/, '')}（已按评论修订）\n\n已逐条采纳你的审阅评论并完成修订：\n\n- 修订依据：${userText.slice(0, 180)}\n- 状态：已保留改前历史快照，可在右侧「审阅」标签核对改动或一键回退。\n`
                : `# ${targetName.replace(/\.[^.]+$/, '')}\n\n由 Telo 依据你的要求生成。\n\n- 请求摘要：${userText}\n`
          }
        };
        const partial: AssistantMessage = {
          ...baseMsg,
          content: [toolCall],
          stopReason: 'toolUse'
        };
        stream.push({ type: 'start', partial });
        stream.push({ type: 'toolcall_start', contentIndex: 0, partial });
        stream.push({ type: 'toolcall_end', contentIndex: 0, toolCall, partial });
        stream.push({ type: 'done', reason: 'toolUse', message: partial });
        stream.end(partial);
        return;
      }

      // Inspect system prompt + ephemeral turn-context for active bot/expert, KB citations, and user memories in offline test mode
      const sysParts: string[] = [];
      const ctxSys = (context as { systemPrompt?: unknown }).systemPrompt;
      if (typeof ctxSys === 'string' && ctxSys.trim()) {
        sysParts.push(ctxSys);
      }
      for (const m of msgs) {
        const role = (m as { role?: string }).role;
        const c = (m as { content?: unknown }).content;
        const text =
          typeof c === 'string'
            ? c
            : Array.isArray(c)
              ? c
                  .map((part) =>
                    part && typeof part === 'object' && 'text' in part
                      ? String((part as { text?: unknown }).text || '')
                      : ''
                  )
                  .join('\n')
              : '';
        if (role === 'system' || text.includes('<!-- TELO_EPHEMERAL_TURN_CONTEXT -->')) {
          sysParts.push(text);
        }
      }
      const sysText = sysParts.join('\n\n');
      const botMatch = sysText.match(/空间里的成员「([^」]+)」/);
      const expertMatch = sysText.match(/当前启用高校角色：([^\n（]+)/);
      const memSection = sysText.match(/用户主动要求记住的内容：\n((?:- .+\n?)+)/);
      const wikiMemSection = sysText.match(/## 用户个人长期记忆页摘要[^\n]*\n((?:- .+\n?)+)/);
      const kbMatch = sysText.match(/^\[出处：([^\]]+)\][^\n]*\n([\s\S]+?)(?=\n\n\[出处：|\n\n##|\n\n用户全局指令：|$)/m);

      const sections: string[] = [];
      if (botMatch) {
        const specSuffix = expertMatch && expertMatch[1] !== botMatch[1] ? `（${expertMatch[1]}）` : '';
        sections.push(`已由 **${botMatch[1]}**${specSuffix} 接手处理，结合岗位职责与当前上下文整理结果如下：`);
      } else if (expertMatch) {
        sections.push(`已按「${expertMatch[1]}」规范进入工作流程。`);
      }
      if (kbMatch) {
        const rawLines = kbMatch[2]
          .split('\n')
          .map((l) => l.trim())
          .filter(Boolean);
        const bodyLines = rawLines.filter((l) => !l.startsWith('#'));
        const excerpt = (bodyLines.length > 0 ? bodyLines : rawLines).join(' ').slice(0, 220);
        sections.push(`依据知识库检索结果，核心原文要点如下：\n> ${excerpt}\n\n**参考出处**：[出处：${kbMatch[1]}]`);
      }
      if ((memSection || wikiMemSection) && /记住|偏好|我是|提醒|风格|记得|背景|记忆|口径/i.test(userText)) {
        const combinedMem = [memSection?.[1]?.trim(), wikiMemSection?.[1]?.trim()].filter(Boolean).join('\n');
        sections.push(`已结合你的长期记忆进行个性化处理：\n${combinedMem}`);
      }
      const invokedSkillMatches = Array.from(
        sysText.matchAll(/### 技能「([^」]+)」\(`\/skill:([^`]+)`\)/g)
      );
      if (invokedSkillMatches.length > 0) {
        const names = invokedSkillMatches.map((m) => `技能「${m[1]}」/skill:${m[2]}`).join('、');
        sections.push(
          `已按指令载入并遵循 ${names} 的完整规程：\n\n- 明确当前任务的核心目标、关键约束与验收口径\n- 按技能标准拆解执行步骤并输出可直接审阅的交付要点`
        );
      }
      if (sections.length === 0 || (sections.length === 1 && botMatch)) {
        const cleanReq = userText.replace(/[。！？.!?]+$/u, '');
        sections.push(
          `已收到你的需求：「${cleanReq}」。\n\n已按 Telo 规范梳理关键步骤与待确认项；如需输出 Word/Excel 成品或核对现有材料，可直接说明目标文件名或点右上角项目文件按钮查看。`
        );
      }

      const thinking = '正在核对岗位职责、知识库出处与 Harness 规则，组织结构化中文回复…';
      const reply = sections.join('\n\n');
      const finalMsg: AssistantMessage = {
        ...baseMsg,
        content: [
          { type: 'thinking', thinking },
          { type: 'text', text: reply }
        ],
        stopReason: 'stop'
      };
      stream.push({ type: 'start', partial: finalMsg });
      stream.push({ type: 'thinking_start', contentIndex: 0, partial: finalMsg });
      stream.push({ type: 'thinking_delta', contentIndex: 0, delta: thinking, partial: finalMsg });
      stream.push({ type: 'thinking_end', contentIndex: 0, content: thinking, partial: finalMsg });
      stream.push({ type: 'text_start', contentIndex: 1, partial: finalMsg });
      stream.push({ type: 'text_delta', contentIndex: 1, delta: reply, partial: finalMsg });
      stream.push({ type: 'text_end', contentIndex: 1, content: reply, partial: finalMsg });
      stream.push({ type: 'done', reason: 'stop', message: finalMsg });
      stream.end(finalMsg);
    });
    return stream;
  };
}

