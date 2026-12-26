import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { MockCaptureBackend } from '../src/capture/mockBackend.js';
import { ControllerContext } from '../src/context.js';
import { ZeroFrameDB } from '../src/db.js';
import { GAME_REGISTRY } from '../src/games/gameRegistry.js';
import { extractHeroOrAgentFromText } from '../src/games/metadataExtractor.js';
import {
  parseValorantLogLine,
  VALORANT_AGENT_CODENAMES,
  ValorantLogWatcher,
} from '../src/services/valorantLogWatcher.js';

describe('v8.6.0 gameRegistry VALORANT updates', () => {
  it('includes Waylay, Veto, Hush with correct roles and Corrode map', () => {
    const val = GAME_REGISTRY.valorant;
    assert.ok(val.maps.includes('Corrode'));
    assert.deepEqual(
      val.roster.find((r) => r.name === 'Waylay'),
      { name: 'Waylay', role: 'Duelist' },
    );
    assert.deepEqual(
      val.roster.find((r) => r.name === 'Veto'),
      { name: 'Veto', role: 'Sentinel' },
    );
    assert.deepEqual(
      val.roster.find((r) => r.name === 'Hush'),
      { name: 'Hush', role: 'Duelist' },
    );
  });
});

describe('v8.6.0 VALORANT local-player agent parsing', () => {
  it('parses Current character and AcknowledgePossession local-player lines', () => {
    const currentChar = parseValorantLogLine(
      '[2026.12.20-10.00.00:000][123]LogShooterPlayerController: Current character: Default__Terra_PC_C',
    );
    assert.ok(currentChar);
    assert.equal(currentChar.kind, 'agent_detected');
    assert.equal(currentChar.agentName, 'Waylay');
    assert.equal(currentChar.agentCodename, 'Terra');

    const baseChar = parseValorantLogLine(
      'LogBasePlayerController: Current character: Default__Pine_PC_C',
    );
    assert.ok(baseChar);
    assert.equal(baseChar.kind, 'agent_detected');
    assert.equal(baseChar.agentName, 'Veto');
    assert.equal(baseChar.agentCodename, 'Pine');

    const possess = parseValorantLogLine(
      "LogPlayerController: AcknowledgePossession('Terra_PC_C_2147388292')",
    );
    assert.ok(possess);
    assert.equal(possess.kind, 'agent_detected');
    assert.equal(possess.agentName, 'Waylay');
    assert.equal(possess.agentCodename, 'Terra');

    const hush = parseValorantLogLine(
      'LogShooterPlayerController: Current character: Default__Paprika_PC_C',
    );
    assert.equal(hush?.agentName, 'Hush');
    assert.equal(VALORANT_AGENT_CODENAMES.terra, 'Waylay');
    assert.equal(VALORANT_AGENT_CODENAMES.pine, 'Veto');
    assert.equal(VALORANT_AGENT_CODENAMES.paprika, 'Hush');
    assert.equal(VALORANT_AGENT_CODENAMES.grenadier, 'KAY/O');
  });

  it('ignores DefaultPawn, None, and teammate asset paths', () => {
    for (const line of [
      'LogShooterPlayerController: Current character: DefaultPawn',
      'LogShooterPlayerController: Current character: Default__DefaultPawn_PC_C',
      'LogShooterPlayerController: Current character: None',
      'LogShooterPlayerController: Current character: Default__None_PC_C',
      "LogPlayerController: AcknowledgePossession('None_PC_C_1234')",
      "LogPlayerController: AcknowledgePossession('DefaultPawn_PC_C_1234')",
      'LogStreaming: Loading /Game/Characters/BountyHunter/S0/BountyHunter_PrimaryAsset',
      '/Game/Characters/Wushu/Wushu_PC_C',
    ]) {
      assert.equal(parseValorantLogLine(line), null, line);
    }
  });

  it('preserves agentCodename and resolves agentName to null for unknown codenames', () => {
    const ev = parseValorantLogLine(
      'LogShooterPlayerController: Current character: Default__UnknownFuture_PC_C',
    );
    assert.ok(ev);
    assert.equal(ev.kind, 'agent_detected');
    assert.equal(ev.agentName, null);
    assert.equal(ev.agentCodename, 'UnknownFuture');
  });

  it('tracks agent state and clears it on match_ended, MainMenuV2, and CharacterSelect', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf_v860_agent_state_'));
    try {
      const logPath = path.join(tmpDir, 'ShooterGame.log');
      fs.writeFileSync(logPath, '');
      const w = new ValorantLogWatcher({ logPath, startAtEnd: false });

      // Cleared by match_ended
      fs.appendFileSync(
        logPath,
        'LogShooterPlayerController: Current character: Default__Terra_PC_C\n',
      );
      await w.poll();
      assert.equal(w.getState().agentName, 'Waylay');
      assert.equal(w.getState().agentCodename, 'Terra');

      fs.appendFileSync(
        logPath,
        'LogGameFlowStateManager: [PlatformTime: 5.0] Transitioning from InGame to TransitionToMainMenu\n',
      );
      await w.poll();
      assert.equal(w.getState().agentName, null);
      assert.equal(w.getState().agentCodename, null);

      // Cleared by MainMenuV2
      fs.appendFileSync(
        logPath,
        "LogPlayerController: AcknowledgePossession('Pine_PC_C_99')\n",
      );
      await w.poll();
      assert.equal(w.getState().agentName, 'Veto');

      fs.appendFileSync(
        logPath,
        'LogMapLoadModel: Update: [Map Name: MainMenuV2 | Changed: TRUE] [Local World: FALSE | Changed: FALSE]\n',
      );
      await w.poll();
      assert.equal(w.getState().agentName, null);
      assert.equal(w.getState().agentCodename, null);

      // Cleared by CharacterSelect
      fs.appendFileSync(
        logPath,
        'LogShooterPlayerController: Current character: Default__Paprika_PC_C\n',
      );
      await w.poll();
      assert.equal(w.getState().agentName, 'Hush');

      fs.appendFileSync(
        logPath,
        'LogMapLoadModel: Update: [Map Name: CharacterSelectPersistentLevel | Changed: TRUE] [Local World: FALSE | Changed: FALSE]\n',
      );
      await w.poll();
      assert.equal(w.getState().agentName, null);
      assert.equal(w.getState().agentCodename, null);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('v8.6.0 metadataExtractor ambiguous scoreboard rejection', () => {
  it('returns null when multiple distinct roster names appear (scoreboard / loading screen)', () => {
    assert.equal(extractHeroOrAgentFromText('valorant', 'Killjoy, Omen, Sage'), null);
    assert.equal(extractHeroOrAgentFromText('overwatch2', 'ANA | MERCY | REINHARDT'), null);
  });

  it('returns the hero/agent when exactly one distinct roster name matches', () => {
    assert.equal(extractHeroOrAgentFromText('valorant', 'AGENT SELECT | WAYLAY | LOCK IN'), 'Waylay');
    assert.equal(extractHeroOrAgentFromText('valorant', 'JETT | JETT | MATCH'), 'Jett');
    assert.equal(extractHeroOrAgentFromText('valorant', 'HUSH | DUELIST'), 'Hush');
    assert.equal(extractHeroOrAgentFromText('valorant', 'VETO | SENTINEL'), 'Veto');
    assert.equal(extractHeroOrAgentFromText('overwatch2', 'Playing as LUCIO'), 'Lúcio');
  });
});

describe('v8.6.0 ControllerContext agent priority (user > log > ocr)', () => {
  let tmpDir: string;
  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf_v860_ctx_'));
  });
  after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('overwrites OCR guess with log-detected agent, never overwrites user-edited agent, and applies agent from state on match_started', async () => {
    const logPath = path.join(tmpDir, 'ShooterGame.log');
    fs.writeFileSync(logPath, '');
    const clipsDir = path.join(tmpDir, 'clips');
    const db = new ZeroFrameDB(':memory:');
    db.updateSettings({ clipsDir, mode: 'full_match' });
    const backend = new MockCaptureBackend({ clipsDir, simulatedSaveLatencyMs: 1 });
    await backend.connect();
    const ctx = new ControllerContext({
      db,
      backend,
      gameWatcherOptions: {
        processFetcher: () => ['explorer.exe', 'VALORANT-Win64-Shipping.exe'],
        cooldownMs: 0,
      },
      valorantLogWatcherOptions: { logPath, pollIntervalMs: 60_000 },
    });

    try {
      await ctx.gameWatcher.pollNow();
      await new Promise((r) => setTimeout(r, 30));
      await ctx.waitForValorantLogIdle();

      // Pre-match agent detection carried into match_started via logState.agentName
      fs.appendFileSync(
        logPath,
        [
          'LogMapLoadModel: Update: [Map Name: Rook | Changed: TRUE] [Local World: FALSE | Changed: FALSE]',
          'LogShooterPlayerController: Current character: Default__Terra_PC_C',
          'LogGameFlowStateManager: [PlatformTime: 1.0] Transitioning from TransitionToInGame to InGame',
          '',
        ].join('\n'),
      );
      await ctx.valorantLogWatcher.poll();
      await ctx.waitForValorantLogIdle();

      const matchId = ctx.activeMatchId!;
      assert.ok(matchId);
      assert.equal(db.getMatch(matchId)?.map_name, 'Corrode');
      assert.equal(db.getMatch(matchId)?.heroOrAgent, 'Waylay');

      // Simulate OCR guess on an inferred/ocr match → log event overwrites it
      db.updateMatch(matchId, { label_source: 'ocr_offline' });
      db.updateMatchMeta(matchId, { heroOrAgent: 'Omen' });
      fs.appendFileSync(
        logPath,
        "LogPlayerController: AcknowledgePossession('Pine_PC_C_2147388292')\n",
      );
      await ctx.valorantLogWatcher.poll();
      await ctx.waitForValorantLogIdle();
      assert.equal(db.getMatch(matchId)?.heroOrAgent, 'Veto');

      // User manual edit → log event must NOT overwrite it
      db.updateMatch(matchId, { label_source: 'user' });
      db.updateMatchMeta(matchId, { heroOrAgent: 'Sage' });
      fs.appendFileSync(
        logPath,
        'LogShooterPlayerController: Current character: Default__Paprika_PC_C\n',
      );
      await ctx.valorantLogWatcher.poll();
      await ctx.waitForValorantLogIdle();
      assert.equal(db.getMatch(matchId)?.heroOrAgent, 'Sage');
    } finally {
      ctx.dispose();
      await backend.disconnect();
      db.close?.();
    }
  });
});
