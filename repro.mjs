import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { Agent } from '@mastra/core/agent';
import { createDurableAgent } from '@mastra/core/agent/durable';
import { EventEmitterPubSub } from '@mastra/core/events';
import { Mastra } from '@mastra/core/mastra';
import { InMemoryStore } from '@mastra/core/storage';
import { Memory } from '@mastra/memory';
import { MastraServer } from '@mastra/hono';
import { serve } from '@hono/node-server';
import { MockLanguageModelV3 } from 'ai/test';
import { Hono } from 'hono';

const gate = () => {
  let release;
  const promise = new Promise(resolve => { release = resolve; });
  return { promise, release };
};
async function waitFor(test, label) {
  const deadline = Date.now() + 5000;
  while (!test()) {
    if (Date.now() > deadline) throw new Error(`Timed out: ${label}`);
    await delay(10);
  }
}

async function probe(blockHistory) {
  const storage = new InMemoryStore({ id: randomUUID() });
  const memory = new Memory({ storage, options: { generateTitle: false } });
  const pubsub = new EventEmitterPubSub();
  const identity = { threadId: randomUUID(), resourceId: 'repro-resource' };
  const now = new Date();
  await memory.saveThread({ thread: { id: identity.threadId, resourceId: identity.resourceId,
    title: 'Reproduction', createdAt: now, updatedAt: now } });

  // Observe real subscribe/unsubscribe calls without changing their behavior.
  const listeners = new Map();
  const subscribe = pubsub.subscribe.bind(pubsub);
  const unsubscribe = pubsub.unsubscribe.bind(pubsub);
  pubsub.subscribe = async (topic, callback, ...args) => {
    await subscribe(topic, callback, ...args);
    if (!topic.startsWith('agent.thread-stream.')) return;
    if (!listeners.has(topic)) listeners.set(topic, new Set());
    listeners.get(topic).add(callback);
  };
  pubsub.unsubscribe = async (topic, callback) => {
    await unsubscribe(topic, callback);
    listeners.get(topic)?.delete(callback);
  };
  const listenerCount = () => [...listeners.values()].reduce((sum, set) => sum + set.size, 0);

  // Gate only the storage read; native setup and HTTP cleanup are unchanged.
  const history = gate();
  let historyEntered = false;
  const recall = memory.recall.bind(memory);
  memory.recall = async (...args) => {
    historyEntered = true;
    if (blockHistory) await history.promise;
    return recall(...args);
  };

  const agent = createDurableAgent({ agent: new Agent({ id: 'repro-agent',
    name: 'Reproduction', instructions: 'Unused', memory,
    model: new MockLanguageModelV3({}),
  }), pubsub, cache: false });
  const mastra = new Mastra({ agents: { agent }, storage, pubsub,
    logger: false, workers: false, recovery: { durableAgents: 'off' } });
  let setupSettled = false;
  let subscription;
  const subscribeToThread = agent.subscribeToThread.bind(agent);
  agent.subscribeToThread = async (...args) => {
    try { subscription = await subscribeToThread(...args); return subscription; }
    finally { setupSettled = true; }
  };

  const app = new Hono();
  let serverRequestSignal;
  app.use('*', async (context, next) => {
    serverRequestSignal = context.req.raw.signal;
    await next();
  });
  await new MastraServer({ app, mastra, prefix: '/api' }).init();
  const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 });
  await waitFor(() => server.listening, 'server listening');
  const client = new AbortController();
  const request = fetch(`http://127.0.0.1:${server.address().port}/api/agents/repro-agent/threads/subscribe`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...identity, withInitialHistory: true }), signal: client.signal,
  }).catch(error => error);
  try {
    await waitFor(() => historyEntered, 'native history read entered');
    const listenersBeforeDisconnect = listenerCount();
    assert.ok(listenersBeforeDisconnect > 0);
    if (!blockHistory) {
      const response = await request;
      assert.equal(response.status, 200);
      assert.equal(setupSettled, true);
    }
    client.abort();
    await waitFor(() => serverRequestSignal?.aborted, 'real HTTP disconnect reached server');
    await delay(1000);
    const result = {
      case: blockHistory ? 'disconnect-during-history' : 'disconnect-after-setup',
      serverSawDisconnect: serverRequestSignal.aborted,
      setupSettled,
      listenersBeforeDisconnect,
      listenersAfterDisconnect: listenerCount(),
    };
    console.log(JSON.stringify(result));
    return result;
  } finally {
    client.abort();
    history.release();
    await waitFor(() => setupSettled, 'setup after history released');
    subscription?.unsubscribe();
    await request;
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await mastra.shutdown();
    await pubsub.close();
  }
}

const control = await probe(false);
const blocked = await probe(true);
assert.equal(control.listenersAfterDisconnect, 0, 'control should clean up');
assert.equal(blocked.serverSawDisconnect, true);
assert.equal(blocked.setupSettled, false, 'native setup remains pending');
assert.equal(blocked.listenersAfterDisconnect, blocked.listenersBeforeDisconnect,
  'listeners remain attached while history is blocked');
