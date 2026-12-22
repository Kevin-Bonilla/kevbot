import { afterEach, describe, expect, it } from 'vitest';
import type { ChatInputCommandInteraction, Client } from 'discord.js';
import {
  buildStatusContent,
  formatUptime,
  statusCommand,
} from '../../src/commands/status';
import type { HostStatus } from '../../src/services/host-status.service';

describe('formatUptime', () => {
  it.each([
    [0, '0s'],
    [45_000, '45s'],
    [125_000, '2m 5s'],
    [3 * 3_600_000 + 2 * 60_000, '3h 2m'],
    [2 * 86_400_000 + 4 * 3_600_000 + 12 * 60_000, '2d 4h 12m'],
  ])('formats %i ms as %s', (ms, expected) => {
    expect(formatUptime(ms)).toBe(expected);
  });
});

const originalCommit = process.env.KEVBOT_COMMIT;
const UPTIME_MS = 3_723_000;

afterEach(() => {
  if (originalCommit === undefined) delete process.env.KEVBOT_COMMIT;
  else process.env.KEVBOT_COMMIT = originalCommit;
});

describe('/status', () => {
  it('reports uptime, build, guild counts, and gateway ping', async () => {
    process.env.KEVBOT_COMMIT = 'abc1234';

    let replyContent = '';
    const interaction = {
      client: {
        uptime: UPTIME_MS,
        isReady: () => true,
        ws: { ping: 42 },
        guilds: {
          cache: new Map([
            ['1', { memberCount: 40 }],
            ['2', { memberCount: 2 }],
          ]),
        },
      },
      reply: async (content: string) => {
        replyContent = content;
      },
    } as unknown as ChatInputCommandInteraction;

    await statusCommand.execute(interaction);

    expect(replyContent).toContain('**Uptime:** 1h 2m');
    expect(replyContent).toContain('abc1234');
    expect(replyContent).toContain(`Node ${process.version}`);
    expect(replyContent).toContain('**Guilds:** 2 · 42 members');
    expect(replyContent).toContain('connected');
    expect(replyContent).toContain('42 ms');
    expect(replyContent).toContain('MB');
    expect(replyContent).toMatch(/^\*\*Battery:\*\* .+$/m);
    expect(replyContent).toMatch(/^\*\*Network:\*\* .+$/m);
  });

  it('falls back to "unknown" when the build did not stamp a commit', async () => {
    delete process.env.KEVBOT_COMMIT;

    let replyContent = '';
    const interaction = {
      client: {
        uptime: 5_000,
        isReady: () => true,
        ws: { ping: -1 },
        guilds: { cache: new Map() },
      },
      reply: async (content: string) => {
        replyContent = content;
      },
    } as unknown as ChatInputCommandInteraction;

    await statusCommand.execute(interaction);

    expect(replyContent).toContain('`unknown`');
    expect(replyContent).toContain('ping unknown');
    expect(replyContent).toMatch(/^\*\*Battery:\*\* .+$/m);
    expect(replyContent).toMatch(/^\*\*Network:\*\* .+$/m);
  });
});

function fakeStatusClient(): Client {
  return {
    uptime: UPTIME_MS,
    isReady: () => true,
    ws: { ping: 42 },
    guilds: {
      cache: new Map([
        ['1', { memberCount: 40 }],
        ['2', { memberCount: 2 }],
      ]),
    },
  } as unknown as Client;
}

describe('buildStatusContent', () => {
  it('renders exact battery and network values after the existing fields', () => {
    process.env.KEVBOT_COMMIT = 'abc1234';

    const content = buildStatusContent(fakeStatusClient(), {
      battery: { kind: 'battery', percent: 87, state: 'charging' },
      network: { kind: 'wifi', interfaceName: 'wlan0' },
    });
    const lines = content.split('\n');

    expect(lines[0]).toBe('**Kevbot status**');
    expect(lines[1]).toMatch(/^\*\*Uptime:\*\* 1h 2m \(awake since <t:\d+:f>\)$/);
    expect(lines[2]).toBe(
      `**Build:** \`abc1234\` on Node ${process.version} (${process.platform}/${process.arch})`
    );
    expect(lines[3]).toBe('**Guilds:** 2 · 42 members');
    expect(lines[4]).toBe('**Gateway:** connected · ping 42 ms');
    expect(lines[5]).toMatch(/^\*\*Memory:\*\* \d+ MB$/);
    expect(lines.slice(6)).toEqual([
      '**Battery:** 87% (charging)',
      '**Network:** Wi-Fi (wlan0)',
    ]);
  });

  it('keeps every existing field when both host probes fall back', () => {
    delete process.env.KEVBOT_COMMIT;

    const content = buildStatusContent(fakeStatusClient(), {
      battery: { kind: 'unavailable' },
      network: { kind: 'unknown' },
    });
    const lines = content.split('\n');

    expect(lines[0]).toBe('**Kevbot status**');
    expect(lines[1]).toMatch(/^\*\*Uptime:\*\* 1h 2m \(awake since <t:\d+:f>\)$/);
    expect(lines[2]).toBe(
      `**Build:** \`unknown\` on Node ${process.version} (${process.platform}/${process.arch})`
    );
    expect(lines[3]).toBe('**Guilds:** 2 · 42 members');
    expect(lines[4]).toBe('**Gateway:** connected · ping 42 ms');
    expect(lines[5]).toMatch(/^\*\*Memory:\*\* \d+ MB$/);
    expect(lines.slice(6)).toEqual([
      '**Battery:** N/A (unavailable)',
      '**Network:** unknown',
    ]);
  });

  it('renders no-battery and Ethernet readings without changing the other fields', () => {
    process.env.KEVBOT_COMMIT = 'abc1234';
    const host: HostStatus = {
      battery: { kind: 'no-battery' },
      network: { kind: 'ethernet', interfaceName: 'enx00e04c371c48' },
    };

    const content = buildStatusContent(fakeStatusClient(), host);

    expect(content).toContain('**Guilds:** 2 · 42 members');
    expect(content).toContain('**Battery:** N/A (no battery)');
    expect(content).toContain('**Network:** Ethernet (enx00e04c371c48)');
  });
});
