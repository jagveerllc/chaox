import {
  DEFAULT_CHOICE,
  choiceKey,
  initialChoice,
  presetSize,
  readChoice,
  writeChoice,
} from './export-options';

/** A Storage whose every call throws, as some browsers' do when site data is blocked. */
const blocked = {
  getItem: () => {
    throw new DOMException('denied', 'SecurityError');
  },
  setItem: () => {
    throw new DOMException('full', 'QuotaExceededError');
  },
} as unknown as Storage;

describe('export options', () => {
  afterEach(() => localStorage.clear());

  it('has presets within the caps: video up to 1920 pixels a side, GIFs up to 800, all 16:9', () => {
    expect(presetSize('webm', 'medium')).toEqual({ width: 1280, height: 720 });
    expect(presetSize('mp4', 'large')).toEqual({ width: 1920, height: 1080 });
    expect(presetSize('gif', 'medium')).toEqual({ width: 640, height: 360 });
    expect(presetSize('gif', 'large')).toEqual({ width: 800, height: 450 });
    for (const format of ['webm', 'mp4', 'gif'] as const) {
      for (const preset of ['small', 'medium', 'large'] as const) {
        const { width, height } = presetSize(format, preset);
        expect(Math.max(width, height)).toBeLessThanOrEqual(format === 'gif' ? 800 : 1920);
        expect(width * 9).toBe(height * 16);
        expect((width % 2) + (height % 2)).toBe(0); // 4:2:0 video needs even sides
      }
    }
  });

  it('keeps a choice per user, and reads back only what it wrote', () => {
    expect(choiceKey('user-1')).toBe('chaox.exportOptions:user-1');
    expect(choiceKey(null)).toBe('chaox.exportOptions');
    writeChoice(localStorage, choiceKey('user-1'), { format: 'gif', size: 'small', title: false });
    expect(readChoice(localStorage, choiceKey('user-1'))).toEqual({
      format: 'gif',
      size: 'small',
      title: false,
    });
    expect(readChoice(localStorage, choiceKey('user-2'))).toBeNull();

    for (const text of [
      'not json',
      '[]',
      'null',
      '{"format":"gif","size":"small"}',
      '{"format":"avi","size":"small","title":true}',
    ]) {
      localStorage.setItem('k', text);
      expect(readChoice(localStorage, 'k')).toBeNull();
    }
  });

  it('carries on where storage is blocked or missing', () => {
    expect(readChoice(blocked, 'k')).toBeNull();
    expect(() => writeChoice(blocked, 'k', DEFAULT_CHOICE)).not.toThrow();
    expect(readChoice(null, 'k')).toBeNull();
    expect(() => writeChoice(undefined, 'k', DEFAULT_CHOICE)).not.toThrow();
  });

  it('starts from the defaults, or the stored choice in a format this browser can make', () => {
    expect(initialChoice(null, ['webm', 'gif'])).toEqual(DEFAULT_CHOICE);
    expect(initialChoice({ format: 'mp4', size: 'large', title: false }, ['webm', 'gif'])).toEqual({
      format: 'webm',
      size: 'large',
      title: false,
    });
    expect(initialChoice(null, ['gif'])).toEqual({ ...DEFAULT_CHOICE, format: 'gif' });
  });
});
