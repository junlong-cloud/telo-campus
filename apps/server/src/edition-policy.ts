// ============================================================================
// Telo-Campus Edition Capability Policy
// Clearly separates Higher-Ed Web Server production capabilities from
// legacy personal-desktop extensions (local shell, personal WeChat, browser ext).
// ============================================================================

export type TeloEditionKind = 'campus-web' | 'desktop';

export interface EditionCapabilitiesPolicy {
  edition: TeloEditionKind;
  localShellEnabled: boolean;
  personalWechatEnabled: boolean;
  browserExtBridgeEnabled: boolean;
  localSkillsScanEnabled: boolean;
}

export function isCampusWebEdition(): boolean {
  return process.env.TELO_RUNTIME_TARGET !== 'desktop';
}

export function isPersonalWechatEnabled(): boolean {
  if (process.env.TELO_DISABLE_PERSONAL_WECHAT === '1') return false;
  if (process.env.TELO_ENABLE_PERSONAL_WECHAT === '1') return true;
  // In strict production campus web deployments, personal WeChat polling is opt-in unless explicitly enabled
  return String(process.env.NODE_ENV || '').toLowerCase() !== 'production';
}

export function isBrowserExtBridgeEnabled(): boolean {
  if (process.env.TELO_DISABLE_BROWSER_EXT === '1') return false;
  if (process.env.TELO_ENABLE_BROWSER_EXT === '1') return true;
  return String(process.env.NODE_ENV || '').toLowerCase() !== 'production';
}

export function getEditionPolicy(): EditionCapabilitiesPolicy {
  const isDesktop = process.env.TELO_RUNTIME_TARGET === 'desktop';
  const localShellEnabled =
    process.env.TELO_DISABLE_LOCAL_SHELL !== '1' &&
    (process.env.TELO_ENABLE_LOCAL_SHELL === '1' || isDesktop);
  const localSkillsScanEnabled =
    process.env.TELO_ENABLE_LOCAL_SKILLS_SCAN === '1' || isDesktop;

  return {
    edition: isDesktop ? 'desktop' : 'campus-web',
    localShellEnabled,
    personalWechatEnabled: isPersonalWechatEnabled(),
    browserExtBridgeEnabled: isBrowserExtBridgeEnabled(),
    localSkillsScanEnabled
  };
}
