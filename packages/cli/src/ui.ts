
const useColor = (): boolean =>
  process.env.NO_COLOR === undefined && process.env.TERM !== 'dumb' && process.stdout.isTTY === true;

export const DIM = '\x1b[2m';
export const BOLD = '\x1b[1m';
export const GREEN = '\x1b[32m';
export const YELLOW = '\x1b[33m';
export const RED = '\x1b[31m';
export const RESET = '\x1b[0m';

const PINE = '\x1b[38;5;29m';
const GOLD = '\x1b[38;5;179m';
const CREAM = '\x1b[38;5;230m';
const MUTED = '\x1b[38;5;245m';

function paint(code: string, s: string): string {
  return useColor() ? `${code}${s}${RESET}` : s;
}

export const c = {
  dim: (s: string) => paint(DIM, s),
  bold: (s: string) => paint(BOLD, s),
  green: (s: string) => paint(GREEN, s),
  yellow: (s: string) => paint(YELLOW, s),
  red: (s: string) => paint(RED, s),
  pine: (s: string) => paint(PINE, s),
  gold: (s: string) => paint(GOLD, s),
  cream: (s: string) => paint(CREAM, s),
  muted: (s: string) => paint(MUTED, s),
};

export function logo(): string {
  const g = (s: string) => paint(PINE, s);
  const gold = (s: string) => paint(GOLD, s);
  const n = paint(CREAM + BOLD, 'N');
  const lines = [
    `  ${g('██')} ${g('██')} ${g('██')}`,
    `  ${g('██████████')}`,
    `  ${g('███')} ${n} ${g('███')}   ${paint(BOLD, 'NorthKeep')}`,
    `  ${g('██████████')}   ${c.muted('your memory · your models · your machine')}`,
    `   ${gold('▜')}${g('██████')}${gold('▛')}`,
    `    ${gold('▜')}${g('████')}${gold('▛')}`,
    `     ${gold('▜██▛')}`,
  ];
  return lines.join('\n');
}

export function createSpinner(label = 'thinking'): { start: () => void; stop: () => void } {
  const frames = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
  let timer: NodeJS.Timeout | null = null;
  let i = 0;
  return {
    start() {
      if (timer !== null || process.stdout.isTTY !== true) return;
      const draw = (): void => {
        process.stdout.write(`\r${c.dim(`${frames[i++ % frames.length]} ${label}…`)}`);
      };
      draw();
      timer = setInterval(draw, 80);
      timer.unref();
    },
    stop() {
      if (timer === null) return;
      clearInterval(timer);
      timer = null;
      process.stdout.write('\r\x1b[2K');
    },
  };
}

export function statusRow(label: string, value: string): string {
  return `  ${c.muted(label.padEnd(11))}${value}`;
}

export function tierDot(tier: 'private' | 'bounded'): string {
  return tier === 'private' ? c.green('● private') : c.yellow('● bounded');
}
