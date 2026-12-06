import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_ROUTERS } from '../src/inventory.js';
import {
  detectLivePingIntent,
  formatLivePingReply,
  resolveDestinationAlias,
} from '../src/spvLivePingTool.js';

describe('SPV On-Demand Live Ping Tool', () => {
  const liveFleet = DEFAULT_ROUTERS.map((r) => ({ ...r, simulated: false }));

  it('resolves aliases, explicit domains, and IPv4 addresses accurately', () => {
    assert.deepEqual(resolveDestinationAlias('cek koneksi ke fb di lolan'), {
      target: 'facebook.com',
      label: 'Facebook (facebook.com)',
    });
    assert.deepEqual(resolveDestinationAlias('ping yt dari bango'), {
      target: 'youtube.com',
      label: 'YouTube (youtube.com)',
    });
    assert.deepEqual(resolveDestinationAlias('tes latensi detik.com di ccr'), {
      target: 'detik.com',
      label: 'detik.com',
    });
    assert.deepEqual(resolveDestinationAlias('ping 8.8.8.8 dari semua site'), {
      target: '8.8.8.8',
      label: '8.8.8.8',
    });
  });

  it('matches target router accurately and does NOT hijack fleet summary queries', () => {
    const fbLolan = detectLivePingIntent('cek koneksi ke fb di lolan', liveFleet);
    assert.ok(fbLolan);
    assert.equal(fbLolan.target, 'facebook.com');
    assert.deepEqual(fbLolan.routers.map((r) => r.id), ['rb750-dn-lolan']);

    const ytBango = detectLivePingIntent('ping youtube dari bango', liveFleet);
    assert.ok(ytBango);
    assert.equal(ytBango.target, 'youtube.com');
    assert.deepEqual(ytBango.routers.map((r) => r.id), ['rb750-dn-bangomolunow']);

    const ttKtg = detectLivePingIntent('tes koneksi tiktok di kotobangon', liveFleet);
    assert.ok(ttKtg);
    assert.equal(ttKtg.target, 'tiktok.com');
    assert.deepEqual(ttKtg.routers.map((r) => r.id), ['rb750-qairen']);

    const detikCcr = detectLivePingIntent('cek latensi detik.com di ccr', liveFleet);
    assert.ok(detikCcr);
    assert.equal(detikCcr.target, 'detik.com');
    assert.deepEqual(detikCcr.routers.map((r) => r.id), ['ccr-momonet-pusat']);

    // Handles real WhatsApp phrasings ("periksa koneksi ...", "/cek koneksi ... dinkotobangon")
    const periksaKtg = detectLivePingIntent('periksa koneksi tiktok di kotobangon', liveFleet);
    assert.ok(periksaKtg);
    assert.equal(periksaKtg.target, 'tiktok.com');
    assert.deepEqual(periksaKtg.routers.map((r) => r.id), ['rb750-qairen']);

    const slashTypoKtg = detectLivePingIntent('/cek koneksi tiktok dinkotobangon', liveFleet);
    assert.ok(slashTypoKtg);
    assert.equal(slashTypoKtg.target, 'tiktok.com');
    assert.deepEqual(slashTypoKtg.routers.map((r) => r.id), ['rb750-qairen']);

    // Customer lookup `/cek <username>` must NOT trigger live ping tool
    assert.equal(detectLivePingIntent('/cek budi_01', liveFleet), null);

    const allSites = detectLivePingIntent('ping 8.8.8.8 dari semua site', liveFleet);
    assert.ok(allSites);
    assert.equal(allSites.target, '8.8.8.8');
    assert.equal(allSites.isMultiRouter, true);
    assert.ok(allSites.routers.length >= 4);

    // Must NOT hijack general fleet ping summary questions
    assert.equal(
      detectLivePingIntent('Cek ping semua router live dan internet 1.1.1.1 / 8.8.8.8, apakah ada yang membengkak?', liveFleet),
      null,
    );
    //Wait: question above mentions 1.1.1.1, let's check both generic without IP and confirm behavior!
    assert.equal(detectLivePingIntent('cek ping semua router apakah ada yang bengkak', liveFleet), null);
  });

  it('formats clean plain-text Indonesian ping results without markdown characters', () => {
    const intent = detectLivePingIntent('cek koneksi ke fb di lolan', liveFleet)!;
    const reply = formatLivePingReply(intent, [
      {
        routerId: 'rb750-dn-lolan',
        routerName: 'RB750Gr3-DN-Lolan',
        agentName: 'RB750-Lolan',
        target: 'facebook.com',
        resolvedIp: '57.144.0.1',
        viaBackup: false,
        metric: {
          target: 'facebook.com',
          label: 'RB750Gr3-DN-Lolan → facebook.com',
          minMs: 32,
          avgMs: 33,
          maxMs: 35,
          packetLossPercent: 0,
          status: 'ok',
          updatedAt: new Date().toISOString(),
        },
      },
    ]);
    assert.ok(reply.includes('RB750Gr3-DN-Lolan'));
    assert.ok(reply.includes('33 ms'));
    assert.ok(reply.includes('57.144.0.1'));
    assert.ok(reply.includes('LANCAR'));
    assert.ok(!reply.includes('*'));
    assert.ok(!reply.includes('#'));
  });
});
