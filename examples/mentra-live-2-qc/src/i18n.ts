import {useSyncExternalStore} from 'react';

import type {Message} from './qc/checks';

/**
 * QC's two languages. English text is the key; `ZH` holds its Chinese. `{name}` marks a value filled in by `t`.
 * The app keeps the choice on the phone (`App.tsx`), so a worker picks it once.
 */
export type Language = 'en' | 'zh';

let current: Language = 'en';
let save: (language: Language) => void = () => undefined;
const listeners = new Set<() => void>();

/** Starts in the language the app saved, and saves each one the worker picks from now on. */
export function initLanguage(saved: string | undefined, saveLanguage: (language: Language) => void) {
  current = saved === 'zh' ? 'zh' : 'en';
  save = saveLanguage;
}

/** The worker picked a language. */
export function setLanguage(language: Language) {
  current = language;
  save(language);
  listeners.forEach(listener => listener());
}

/** The current language; components that call it re-render when it changes. */
export function useLanguage(): Language {
  return useSyncExternalStore(
    listener => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => current,
  );
}

/** `en` in the current language, with `{name}` replaced by `params.name`. */
export function t(en: string, params?: Record<string, string | number | Message>): string {
  const text = current === 'zh' ? (ZH[en] ?? en) : en;
  return params
    ? text.replace(/\{(\w+)\}/g, (_, key: string) => {
        const value = params[key] ?? '';
        return typeof value === 'object' ? t(value.text, value.params) : String(value);
      })
    : text;
}

const ZH: Record<string, string> = {
  // Start page
  'Mentra QC': 'Mentra 质检',
  'Turn the unit on, then press Start.': '打开眼镜电源，然后按“开始”。',
  Start: '开始',
  'Allow permissions': '允许权限',
  'Allow every permission to start: {list}': '请允许所有权限后再开始：{list}',
  "Mentra Engine didn't start: {error}": 'Mentra Engine 未能启动：{error}',

  // Checklist
  'Checking a unit': '正在检查眼镜',
  'Checking {unit}': '正在检查 {unit}',
  PASS: '合格',
  FAIL: '不合格',
  'Not run': '未执行',
  'Next unit': '下一台',
  Pairing: '配对',
  Update: '升级',
  Versions: '版本',
  Photo: '照片',
  Video: '视频',
  'Gallery sync': '相册同步',
  'Serial and MACs': '序列号和 MAC',
  Board: '主板',
  'Faults not reported': '未上报故障信息',
  'Faults: {faults}': '故障：{faults}',
  'No faults': '无故障',
  Battery: '电池',
  LED: '指示灯',
  Microphone: '麦克风',
  Speakers: '扬声器',
  "The photo isn't a readable JPEG": '照片不是可读的 JPEG',
  '{mp} MP, no thumbnail to judge': '{mp} MP，没有缩略图可判断',
  'Too dark: brightness {brightness}': '太暗：亮度 {brightness}',
  'Too bright: brightness {brightness}': '太亮：亮度 {brightness}',
  'Flat image: contrast {contrast}': '画面无层次：对比度 {contrast}',
  '{mp} MP · sharpness {sharpness}': '{mp} MP · 清晰度 {sharpness}',
  "The phone's audio doesn't go to the glasses": '手机音频没有输出到眼镜',
  '{faults} (L {left}, R {right}, room {room} dB)': '{faults}（左 {left}，右 {right}，环境 {room} dB）',
  '{first} · {second}': '{first} · {second}',
  'Left amplifier not detected': '未检测到左功放',
  'Right amplifier not detected': '未检测到右功放',
  'Left speaker not heard': '未听到左扬声器',
  'Right speaker not heard': '未听到右扬声器',
  "Can't measure: the microphone recorded no sound": '无法测量：麦克风未录到声音',
  'L {left} · R {right} dB': '左 {left} · 右 {right} dB',
  'Wi-Fi scan': 'Wi-Fi 扫描',
  'Missing: {missing}': '缺少：{missing}',
  '{level}%': '{level}%',
  '{level}% · charging': '{level}% · 充电中',
  '{count} colors': '{count} 种颜色',
  '{count} networks': '{count} 个网络',
  'The scan found no networks': '没有扫描到网络',
  'Mic fault: {reason}': '麦克风故障：{reason}',
  'Only {seconds} s of sound arrived': '只收到 {seconds} 秒声音',
  '{db} dB': '{db} dB',
  'Silent: every sample is zero': '无声：所有采样都为零',
  'No answer within {seconds} s': '{seconds} 秒内无响应',

  // Pairing
  'Unpairing this phone': '正在解除这台手机的配对',
  'Unpair': '解除配对',
  'Owner cleared': '已清除绑定',
  'Could not unpair this phone: {error}': '无法解除这台手机的配对：{error}',
  'Press the power button 3 times': '按电源键 3 次',
  'Which unit?': '哪一台？',
  'Tap the code the unit said.': '请点眼镜播报的编号。',
  'Pairing {unit}': '正在配对 {unit}',
  'Pairing audio': '正在配对音频',
  'Tap Pair if the phone asks.': '如果手机询问，请点“配对”。',
  'the unit': '眼镜',
  'Pairing stopped on its {page} page': '配对在 {page} 页面停止',
  'Pairing failed: {error}': '配对失败：{error}',
  "Pairing couldn't start. Press the power button 3 times again and keep the unit close.":
    '配对未能开始。请再按电源键 3 次，并把眼镜放近一些。',

  // Checks
  'Updated': '已升级',
  'Up to date': '已是最新',
  'Battery {level}%: charge the unit': '电量 {level}%：请给设备充电',
  'Update failed: {error}': '升级失败：{error}',
  'Update stopped: {screen}': '升级中止：{screen}',
  'Installing': '正在安装',
  'Installing {percent}%': '正在安装 {percent}%',
  'The unit is restarting': '设备正在重启',
  'Reconnecting': '正在重新连接',
  'Checking the version': '正在检查版本',
  '5 s': '5 秒',
  "The test photo and video aren't in the glasses' gallery": '眼镜相册里没有测试照片和视频',
  'Sync {state}: {reason}': '同步{state}：{reason}',
  'no reason given': '未说明原因',
  error: '出错',
  cancelled: '已取消',
  '{photos} photo(s), {videos} video(s) · {mb} MB in {seconds} s': '{photos} 张照片，{videos} 段视频 · {mb} MB，{seconds} 秒',

  // Update screens
  'Your glasses may install more than one update and restart several times. Keep them nearby until finished.':
    '眼镜可能会安装多个更新并重启几次。完成前请放在附近。',
  'Connected devices will perform automatic updates. Automatic updates can be disabled in Device Settings':
    '已连接的设备会自动升级。可在设备设置中关闭自动升级',
  'This app requires an earlier glasses software version. Your photos and videos will be preserved, but glasses settings will be reset and restored automatically after the change.':
    '此应用需要较早的眼镜软件版本。照片和视频会保留，眼镜设置会被重置，并在更换后自动恢复。',
  'Set EXPO_PUBLIC_ASG_OTA_VERSION_URL when you intentionally want to test an OTA manifest.':
    '如需测试 OTA 清单，请设置 EXPO_PUBLIC_ASG_OTA_VERSION_URL。',
  Later: '稍后',
  '{device} is currently at {battery}% battery. Charge it to at least 25% before updating.':
    '{device} 当前电量 {battery}%。请先充到至少 25% 再升级。',
  Done: '完成',
  Continue: '继续',
  'This mobile app is a development build, so automatic glasses updates are disabled.':
    '此手机应用是开发版本，眼镜自动升级已关闭。',
  'Your glasses are running custom software. Automatic updates are disabled to preserve it.':
    '眼镜运行的是自定义软件。为保留它，自动升级已关闭。',
  Retry: '重试',
  'Update information for this version of the app is unavailable. Please check the app store for a newer version of the Mentra App.':
    '无法获取此应用版本的升级信息。请到应用商店查看 Mentra 应用的新版本。',
  'The update is installed. Keep your glasses nearby and leave this screen open while they finish starting.':
    '更新已安装。请让眼镜保持在附近，并保持此页面打开，直到眼镜启动完成。',
  'Your glasses are now on the required version. Their settings were reset and are being restored automatically.':
    '眼镜已是所需版本。设置已重置，正在自动恢复。',
  "Your glasses restarted with new firmware. One more step: they'll now continue to the required version.":
    '眼镜已用新固件重启。还有一步：接下来会继续升级到所需版本。',
};
