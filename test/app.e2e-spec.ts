import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { App } from 'supertest/types';
import { AppModule } from './../src/app.module';
import { configureApp } from './../src/shared/app-config.util';

describe('AppController (e2e)', () => {
  let app: INestApplication<App>;

  // Boot the full app once for the whole suite — each boot takes ~15s due to
  // bootstrap/registration attempts, and the tests are independent HTTP calls.
  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleFixture.createNestApplication();
    configureApp(app);
    await app.init();
  }, 120000);

  afterAll(async () => {
    await app.close();
  });

  it('/ (GET)', () => {
    return request(app.getHttpServer())
      .get('/')
      .expect(200)
      .expect('Content-Type', /html/)
      .expect(/<!DOCTYPE html>/i);
  });

  describe('input validation (C1)', () => {
    it('rejects register-miner without metadata/minerIp (400)', () => {
      return request(app.getHttpServer())
        .post('/api/register-miner')
        .send({})
        .expect(400);
    });

    it('rejects register-miner with wrong types (400)', () => {
      return request(app.getHttpServer())
        .post('/api/register-miner')
        .send({ metadata: 'not-an-object', minerIp: 123 })
        .expect(400);
    });

    it('rejects invalid miner name param (400)', () => {
      return request(app.getHttpServer())
        .get('/miner-software/a;b/info')
        .expect(400);
    });

    it('accepts valid miner name param shape (not 400)', async () => {
      // xmrig exists in this repo layout; a valid name must not fail validation.
      const res = await request(app.getHttpServer()).get(
        '/miner-software/xmrig/info',
      );
      expect(res.status).not.toBe(400);
    });

    it('rejects out-of-range logs limit (400)', () => {
      return request(app.getHttpServer()).get('/logs?limit=0').expect(400);
    });

    it('rejects invalid action status (400)', () => {
      return request(app.getHttpServer())
        .put('/api/miner-actions/abc123/complete')
        .send({ status: 'NOPE' })
        .expect(400);
    });
  });

  describe('security headers (C2)', () => {
    it('sets helmet headers', async () => {
      const res = await request(app.getHttpServer()).get('/health');
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.headers['x-frame-options']).toBeDefined();
    });

    it('allows same-origin dashboard (no CORS block for localhost)', async () => {
      const res = await request(app.getHttpServer())
        .get('/health')
        .set('Origin', 'http://localhost:3000');
      expect(res.headers['access-control-allow-origin']).toBe(
        'http://localhost:3000',
      );
    });

    it('blocks unknown cross origins (CORS)', async () => {
      const res = await request(app.getHttpServer())
        .get('/health')
        .set('Origin', 'http://evil.example.com');
      expect(res.headers['access-control-allow-origin']).toBeUndefined();
    });
  });

  describe('rate limiting (C3)', () => {
    it('returns 429 after the actions burst limit (10/min)', async () => {
      const statuses: number[] = [];
      for (let i = 0; i < 12; i++) {
        // eslint-disable-next-line no-await-in-loop
        const res = await request(app.getHttpServer())
          .post('/actions/check')
          .send({});
        statuses.push(res.status);
      }
      expect(statuses).toContain(429);
    }, 30000);
  });
});
