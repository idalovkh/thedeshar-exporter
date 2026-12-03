const platforms = ['Windows', 'macOS', 'Linux', 'Chrome OS', 'Android', 'iOS', 'unknown'];
export const knownReportPlatform = value => platforms.includes(value);

export function reportEnvironment(navigator = globalThis.navigator) {
  const agent = navigator?.userAgent || '';
  const hints = navigator?.userAgentData;
  const platform = platforms.find(name => name === hints?.platform) ??
    [[/Windows NT/, 'Windows'], [/CrOS/, 'Chrome OS'], [/Android/, 'Android'], [/iPad|iPhone/, 'iOS'],
      [/Macintosh|Mac OS X/, 'macOS'], [/Linux/, 'Linux']].find(([pattern]) => pattern.test(agent))?.[1] ?? 'unknown';
  for (const [name, brand, pattern] of [
    ['Edg', 'Microsoft Edge', /\bEdg(?:A|iOS)?\/(\d+(?:\.\d+){0,3})\b/],
    ['Chrome', 'Google Chrome', /\bChrome\/(\d+(?:\.\d+){0,3})\b/],
    ['Chromium', 'Chromium', /\bChromium\/(\d+(?:\.\d+){0,3})\b/],
  ]) {
    const version = agent.match(pattern)?.[1] || hints?.brands?.find(item => item.brand === brand)?.version;
    if (typeof version === 'string' && /^\d{1,5}(?:\.\d{1,8}){0,3}$/.test(version)) {
      return { browserVersion: name + '/' + version, platform };
    }
  }
  return { browserVersion: 'unknown', platform };
}
