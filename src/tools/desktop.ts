import { spawn } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { imagePart, textPart } from '../content.ts';
import type { Tool, ToolResult } from './types.ts';

// Desktop control for Windows and macOS. Input and capture run in a small Python helper:
// pyautogui (mouse/keyboard), Pillow ImageGrab (screenshots), pyperclip (non-ASCII text).
// Install once: python3 -m pip install pyautogui pillow pyperclip
// macOS also needs Accessibility and Screen Recording permission for the host app.

export const DESKTOP_TOOL_NAMES = ['desktop_screenshot', 'desktop_mouse', 'desktop_keyboard'] as const;

const HELPER_SCRIPT = String.raw`
import json, sys
import pyautogui
from PIL import ImageGrab
pyautogui.FAILSAFE = True
req = json.loads(sys.stdin.read())
action = req['action']
out = {}
if action == 'screenshot':
    try:
        img = ImageGrab.grab()
    except Exception:
        img = None
    if img is None:
        raise SystemExit('Screen capture failed. On macOS, grant Screen Recording to the app running this agent (System Settings > Privacy & Security > Screen Recording), then restart that app.')
    img.save(req['path'], 'PNG')
    lw, lh = pyautogui.size()
    out = {'width': img.width, 'height': img.height, 'logicalWidth': lw, 'logicalHeight': lh}
elif action == 'move':
    pyautogui.moveTo(req['x'], req['y'], duration=0.2)
elif action == 'click':
    pyautogui.click(req['x'], req['y'], clicks=req.get('clicks', 1), button=req.get('button', 'left'))
elif action == 'drag':
    pyautogui.moveTo(req['x'], req['y'], duration=0.2)
    pyautogui.dragTo(req['x2'], req['y2'], duration=0.4, button=req.get('button', 'left'))
elif action == 'scroll':
    pyautogui.scroll(req['amount'], x=req.get('x'), y=req.get('y'))
elif action == 'type':
    text = req['text']
    if text.isascii():
        pyautogui.write(text, interval=0.02)
    else:
        import pyperclip
        pyperclip.copy(text)
        pyautogui.hotkey('command' if sys.platform == 'darwin' else 'ctrl', 'v')
elif action == 'hotkey':
    pyautogui.hotkey(*req['keys'])
else:
    raise SystemExit('unknown action: ' + action)
print(json.dumps({'ok': True, **out}))
`;

const HELPER_PATH = path.join(os.tmpdir(), 'mini-agent-desktop-helper.py');

type HelperRequest = { action: string } & Record<string, unknown>;

function pythonCommand(): string {
  return process.platform === 'win32' ? 'python' : 'python3';
}

async function runHelper(request: HelperRequest, signal?: AbortSignal): Promise<Record<string, unknown>> {
  await writeFile(HELPER_PATH, HELPER_SCRIPT, 'utf8');
  const python = pythonCommand();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(Object.assign(new Error('Operation aborted'), { name: 'AbortError' }));
      return;
    }
    const child = spawn(python, [HELPER_PATH], { stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const onAbort = () => child.kill();
    const timer = setTimeout(() => child.kill(), 30_000);
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
    child.on('error', (error) => {
      cleanup();
      reject(new Error(`Cannot start ${python} (${error.message}). Install Python 3 and run: ${python} -m pip install pyautogui pillow pyperclip`));
    });
    child.on('close', (code) => {
      cleanup();
      if (signal?.aborted) {
        reject(Object.assign(new Error('Operation aborted'), { name: 'AbortError' }));
        return;
      }
      if (code !== 0) {
        reject(new Error(stderr.trim().slice(-800) || `Desktop helper exited with code ${code}`));
        return;
      }
      try {
        const lines = stdout.trim().split(/\r?\n/);
        resolve(JSON.parse(lines[lines.length - 1] ?? '{}') as Record<string, unknown>);
      } catch {
        reject(new Error(`Unexpected desktop helper output: ${stdout.slice(0, 300)}`));
      }
    });
    child.stdin.end(JSON.stringify(request));
  });
}

async function guarded(work: () => Promise<ToolResult>): Promise<ToolResult> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') throw error;
    return { content: error instanceof Error ? error.message : String(error), isError: true };
  }
}

function numberArg(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(`${label} must be a number`);
  return value;
}

function textArg(value: unknown, label: string): string {
  if (typeof value !== 'string') throw new Error(`${label} must be a string`);
  return value;
}

function mouseRequest(args: Record<string, unknown>): HelperRequest {
  const action = String(args.action);
  switch (action) {
    case 'move':
      return { action: 'move', x: numberArg(args.x, 'x'), y: numberArg(args.y, 'y') };
    case 'click':
    case 'double_click':
    case 'right_click':
      return {
        action: 'click',
        x: numberArg(args.x, 'x'),
        y: numberArg(args.y, 'y'),
        clicks: action === 'double_click' ? 2 : 1,
        button: action === 'right_click' ? 'right' : 'left',
      };
    case 'drag':
      return {
        action: 'drag',
        x: numberArg(args.x, 'x'),
        y: numberArg(args.y, 'y'),
        x2: numberArg(args.x2, 'x2'),
        y2: numberArg(args.y2, 'y2'),
      };
    case 'scroll':
      return {
        action: 'scroll',
        amount: numberArg(args.amount, 'amount'),
        x: args.x === undefined ? null : numberArg(args.x, 'x'),
        y: args.y === undefined ? null : numberArg(args.y, 'y'),
      };
    default:
      throw new Error(`Unknown mouse action: ${action}`);
  }
}

function keyboardRequest(args: Record<string, unknown>): HelperRequest {
  const action = String(args.action);
  if (action === 'type') return { action: 'type', text: textArg(args.text, 'text') };
  if (action === 'hotkey') {
    const keys = args.keys;
    if (!Array.isArray(keys) || keys.length === 0 || keys.some((key) => typeof key !== 'string' || !key.trim())) {
      throw new Error('keys must be a non-empty array of key names');
    }
    return { action: 'hotkey', keys };
  }
  throw new Error(`Unknown keyboard action: ${action}`);
}

const screenshotTool: Tool = {
  name: 'desktop_screenshot',
  displayName: 'Desktop screenshot',
  description: 'Capture the whole desktop (Windows or macOS) and return it as an image. Call this before mouse or keyboard actions to see the current state. Screenshot pixels may be larger than the logical screen size used by desktop_mouse on HiDPI/Retina displays; the result reports both.',
  source: { kind: 'local' },
  annotations: { title: 'Desktop screenshot', readOnlyHint: true, openWorldHint: false },
  capabilities: { writeWorkspace: true, executeProcess: true, requiresApproval: true },
  parameters: { type: 'object', properties: {}, additionalProperties: false },
  execute: (_args, signal, options) => guarded(async () => {
    const dir = path.join(options?.cwd ?? process.cwd(), 'artifacts', 'desktop');
    await mkdir(dir, { recursive: true });
    const file = path.join(dir, `screenshot-${Date.now()}.png`);
    const shot = await runHelper({ action: 'screenshot', path: file }, signal);
    const bytes = await readFile(file);
    return {
      content: [
        textPart(`Screenshot ${String(shot.width)}x${String(shot.height)} px (logical screen ${String(shot.logicalWidth)}x${String(shot.logicalHeight)}), saved to ${file}. Use logical coordinates for desktop_mouse.`),
        imagePart('image/png', bytes.toString('base64'), path.basename(file)),
      ],
    };
  }),
};

const mouseTool: Tool = {
  name: 'desktop_mouse',
  displayName: 'Desktop mouse',
  description: 'Move the mouse, click, double-click, right-click, drag, or scroll on the whole desktop. Coordinates are logical screen points (see desktop_screenshot). Moving the pointer into a screen corner aborts the action (pyautogui failsafe).',
  source: { kind: 'local' },
  annotations: { title: 'Desktop mouse', readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  capabilities: { executeProcess: true, destructive: true, requiresApproval: true },
  parameters: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['move', 'click', 'double_click', 'right_click', 'drag', 'scroll'] },
      x: { type: 'number', description: 'Logical x coordinate (move, click, drag start, scroll anchor).' },
      y: { type: 'number', description: 'Logical y coordinate.' },
      x2: { type: 'number', description: 'Drag end x.' },
      y2: { type: 'number', description: 'Drag end y.' },
      amount: { type: 'integer', description: 'Scroll clicks; positive scrolls up, negative down.' },
    },
    required: ['action'],
    additionalProperties: false,
  },
  execute: (args, signal) => guarded(async () => {
    const action = String(args.action);
    await runHelper(mouseRequest(args), signal);
    return { content: `Mouse ${action} done.` };
  }),
};

const keyboardTool: Tool = {
  name: 'desktop_keyboard',
  displayName: 'Desktop keyboard',
  description: 'Type text or press a hotkey in the focused window. Non-ASCII text (e.g. Chinese) is pasted through the clipboard, which overwrites the current clipboard contents. Key names follow pyautogui: enter, tab, esc, backspace, shift, ctrl, alt, win (Windows), command (macOS), letters and digits. Example hotkeys: ["ctrl", "l"] on Windows, ["command", "l"] on macOS.',
  source: { kind: 'local' },
  annotations: { title: 'Desktop keyboard', readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  capabilities: { executeProcess: true, destructive: true, requiresApproval: true },
  parameters: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['type', 'hotkey'] },
      text: { type: 'string', description: 'Text to type (for action=type).' },
      keys: { type: 'array', items: { type: 'string' }, description: 'Keys pressed together (for action=hotkey).' },
    },
    required: ['action'],
    additionalProperties: false,
  },
  execute: (args, signal) => guarded(async () => {
    await runHelper(keyboardRequest(args), signal);
    return { content: `Keyboard ${String(args.action)} done.` };
  }),
};

export function createDesktopTools(): Tool[] {
  return [screenshotTool, mouseTool, keyboardTool];
}
