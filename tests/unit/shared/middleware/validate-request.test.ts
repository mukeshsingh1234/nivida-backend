import express from 'express';
import request from 'supertest';
import { z } from 'zod';

import { errorHandler } from '../../../../src/shared/middleware/error';
import { requestId } from '../../../../src/shared/middleware/request-id';
import { validate } from '../../../../src/shared/middleware/validate-request';

const app = express();
app.use(requestId());
app.use(express.json());
app.post(
  '/items/:id',
  validate({
    params: z.object({ id: z.coerce.number().int().positive('id must be a positive number.') }),
    query: z.object({
      limit: z.coerce.number().int().min(1).max(50, 'limit must be between 1 and 50.').default(20),
    }),
    body: z.object({
      email: z.email('Enter a valid email address.').max(254),
      code: z.string().regex(/^\d{6}$/, 'The code must be 6 digits.'),
    }),
  }),
  (req, res) => {
    res.json({ params: req.params, query: req.query, body: req.body as unknown });
  },
);
app.use(errorHandler());

describe('validate', () => {
  it('passes parsed and coerced values to the handler', async () => {
    const res = await request(app)
      .post('/items/7?limit=5')
      .send({ email: 'owner@example.com', code: '482913' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      params: { id: 7 },
      query: { limit: 5 },
      body: { email: 'owner@example.com', code: '482913' },
    });
  });

  it('applies schema defaults', async () => {
    const res = await request(app).post('/items/7').send({ email: 'a@b.co', code: '123456' });
    expect(res.body.query).toEqual({ limit: 20 });
  });

  it('answers 422 with one entry per invalid field', async () => {
    const res = await request(app).post('/items/7').send({ email: 'nope', code: '12' });
    expect(res.status).toBe(422);
    expect(res.body.error).toMatchObject({
      code: 'VALIDATION_ERROR',
      message: 'Some fields are not valid.',
      details: [
        { field: 'email', message: 'Enter a valid email address.' },
        { field: 'code', message: 'The code must be 6 digits.' },
      ],
    });
  });

  it('reports problems in params, query and body together', async () => {
    const res = await request(app).post('/items/-1?limit=500').send({ code: '123456' });
    expect(res.status).toBe(422);
    const fields = (res.body.error.details as { field: string }[]).map((d) => d.field);
    expect(fields).toEqual(['id', 'limit', 'email']);
  });

  it('names the part when the whole body is wrong', async () => {
    const res = await request(app)
      .post('/items/7')
      .set('Content-Type', 'application/json')
      .send('[1,2]');
    expect(res.status).toBe(422);
    expect(res.body.error.details).toEqual([{ field: 'body', message: expect.any(String) }]);
  });

  it('does not call the handler when validation fails', async () => {
    const handler = jest.fn();
    const local = express();
    local.use(requestId());
    local.get('/x', validate({ query: z.object({ q: z.string() }) }), handler);
    local.use(errorHandler());
    const res = await request(local).get('/x');
    expect(res.status).toBe(422);
    expect(handler).not.toHaveBeenCalled();
  });
});
