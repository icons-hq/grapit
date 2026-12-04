import 'reflect-metadata';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Agent } from 'node:http';
import request from 'supertest';
import { AxReadController } from './ax-read.controller.js';
import { AxReadGuard } from './ax-read.guard.js';
import { AxReadInvalid, AxReadService } from './ax-read.service.js';

const SECRET = 'fixture-ax-secret-0123456789';

describe('AX read route HTTP contract', () => {
  let app: INestApplication;
  let agent: Agent;
  let configured = SECRET;
  const service = { catalog: vi.fn(), read: vi.fn(), note: vi.fn() };
  const call = (method: 'get' | 'post', path = '/internal/ax/data') =>
    request(app.getHttpServer())[method](path).agent(agent);

  beforeAll(async () => {
    // Vitest does not emit decorator metadata; restore what tsc emits in production.
    Reflect.defineMetadata('design:paramtypes', [AxReadService], AxReadController);
    Reflect.defineMetadata('design:paramtypes', [ConfigService], AxReadGuard);
    const module = await Test.createTestingModule({
      controllers: [AxReadController],
      providers: [
        AxReadGuard,
        { provide: AxReadService, useValue: service },
        { provide: ConfigService, useValue: { get: (_key: string, fallback: string) => configured || fallback } },
      ],
    }).compile();
    app = module.createNestApplication();
    await app.init();
    await app.listen(0, '127.0.0.1');
    agent = new Agent({ keepAlive: true, maxSockets: 1 });
  });

  afterAll(async () => {
    agent?.destroy();
    await app?.close();
  });

  beforeEach(() => {
    configured = SECRET;
    service.catalog.mockReset().mockResolvedValue({ tables: [] });
    service.read.mockReset().mockResolvedValue({ table: 'public.venues', rows: [], next: null });
    service.note.mockReset().mockResolvedValue(undefined);
  });

  it('stays closed without a well-formed secret and to any other bearer', async () => {
    expect((await call('post').send({})).status).toBe(401);
    expect((await call('post').set('authorization', 'Bearer wrong-secret-0123456789ab').send({})).status).toBe(401);
    expect((await call('get').set('authorization', `Basic ${SECRET}`)).status).toBe(401);
    for (const unusable of ['', 'short', `${SECRET} with spaces`]) {
      configured = unusable;
      const response = await call('post').set('authorization', `Bearer ${unusable}`).send({});
      expect(response.status).toBe(401);
      expect(response.body.error).toBe('unauthorized');
    }
    expect(service.catalog).not.toHaveBeenCalled();
    expect(service.read).not.toHaveBeenCalled();
  });

  it('returns the catalog without a table and a page with one', async () => {
    const catalog = await call('post').set('authorization', `Bearer ${SECRET}`).send({});
    expect(catalog.status).toBe(200);
    expect(catalog.headers['cache-control']).toBe('no-store');
    expect(catalog.body).toEqual({ tables: [] });

    const after = { at: '2026-10-01T00:00:00.123456+00:00', key: { id: 'a' } };
    const page = await call('post')
      .set('authorization', `Bearer ${SECRET}`)
      .send({ table: 'public.venues', after, where: { id: ['a'] }, settled: false, limit: 10 });
    expect(page.status).toBe(200);
    expect(service.read).toHaveBeenCalledWith({
      table: 'public.venues', columns: null, after, where: { id: ['a'] }, limit: 10, settled: false,
    });

    const viaGet = await call('get', '/internal/ax/data?table=public.venues&columns=id,name&limit=5')
      .set('authorization', `Bearer ${SECRET}`);
    expect(viaGet.status).toBe(200);
    expect(service.read).toHaveBeenLastCalledWith({
      table: 'public.venues', columns: ['id', 'name'], after: null, where: null, limit: 5, settled: null,
    });
  });

  it('answers 400 to a malformed request and records it without values', async () => {
    const bodies: unknown[] = [
      { table: 'venues' },
      { table: 'public.venues; drop table users' },
      { table: 'public.venues', columns: ['id"'] },
      { table: 'public.venues', limit: 1001 },
      { table: 'public.venues', where: { id: 'a' } },
      { table: 'public.venues', extra: true },
      [],
    ];
    for (const body of bodies) {
      const response = await call('post').set('authorization', `Bearer ${SECRET}`).send(body as object);
      expect(response.status, JSON.stringify(body)).toBe(400);
      expect(response.body.error).toBe('invalid_request');
    }
    const viaGet = await call('get', '/internal/ax/data?table=public.venues&where=x').set('authorization', `Bearer ${SECRET}`);
    expect(viaGet.status).toBe(400);
    expect(service.read).not.toHaveBeenCalled();
    expect(service.note).toHaveBeenCalledTimes(bodies.length + 1);

    service.read.mockRejectedValueOnce(new AxReadInvalid('unknown_table'));
    const unknown = await call('post').set('authorization', `Bearer ${SECRET}`).send({ table: 'public.nope' });
    expect(unknown.status).toBe(400);
    expect(service.note).toHaveBeenLastCalledWith('rejected', { table: 'public.nope' });
  });

  it('answers 502 without the cause when the read fails', async () => {
    service.read.mockRejectedValueOnce(new Error('connection to 10.0.0.5 refused'));
    const response = await call('post').set('authorization', `Bearer ${SECRET}`).send({ table: 'public.venues' });
    expect(response.status).toBe(502);
    expect(response.body.error).toBe('read_failed');
    expect(JSON.stringify(response.body)).not.toContain('10.0.0.5');
    expect(service.note).toHaveBeenCalledWith('failed', { table: 'public.venues' });
  });
});
