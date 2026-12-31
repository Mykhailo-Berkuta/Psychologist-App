"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
// No connection is opened by these pure validation tests. Never load .env.
process.env.PSYCHOLOGIST_SKIP_DOTENV = "1";
const { cents, decimal, databaseCents, sqlDate, sqlDateTime, id, STATUS, BusinessError } = require("../services/businessRules");
const { paymentMaximum } = require("../services/paymentService");
const { deadlineDue } = require("../services/paymentDeadlineService");
const { closePool } = require("../db/connection");
test.after(() => closePool());

test("money stored as exact integer cents; no floating rounding, exponents, NaN or excess decimals", () => {
  assert.equal(cents("0.29"),29n);
  assert.equal(cents("0001.2"),120n);
  assert.equal(cents("999999.99"),99999999n);
  assert.equal(decimal(29n),"0.29");
  assert.equal(decimal(-101n),"-1.01");
  assert.equal(databaseCents("-0.01"),-1n);
  assert.equal(databaseCents("999999999999999999.99"),99999999999999999999n);
  for (const value of ["0.001","1e3","NaN","0x10","-1","1000000.00",null,[]]) {
    assert.throws(()=>cents(value),BusinessError);
  }
  assert.throws(()=>cents("0",{min:1n}),BusinessError);
});

test("date, time and identifiers reject impossible or ambiguous input", () => {
  assert.equal(sqlDate("2028-02-29"),"2028-02-29");
  assert.equal(sqlDateTime("2028-02-29T10:01"),"2028-02-29 10:01:00");
  assert.equal(id("001","ID"),1);
  for (const value of ["2026-02-29","2026-02-30","2026-13-01","0000-01-01"]) assert.throws(()=>sqlDate(value),BusinessError);
  for (const value of ["2026-02-30T10:00","2026-03-01T24:00","2026-03-01T00:60","2026-03-01T00:00Z",null]) assert.throws(()=>sqlDateTime(value),BusinessError);
  for (const value of [0,-1,"1e2","0x1","99999999999999999999",{}]) assert.throws(()=>id(value,"ID"),BusinessError);
});

test("payment/refund capacity follows consultation state including legacy completed overpayment", () => {
  const maximum = (status,net,mode) => paymentMaximum({status,agreed_price:"100.00"},net,mode);
  assert.equal(maximum(STATUS.PLANNED,3000n,"payment"),7000n);
  assert.equal(maximum(STATUS.CONFIRMED,3000n,"refund"),3000n);
  assert.equal(maximum(STATUS.CANCELLED,3000n,"payment"),0n);
  assert.equal(maximum(STATUS.CANCELLED,3000n,"refund"),3000n);
  assert.equal(maximum(STATUS.RESCHEDULED,0n,"payment"),0n);
  assert.equal(maximum(STATUS.NO_SHOW,3000n,"refund"),3000n);
  assert.equal(maximum(STATUS.COMPLETED,3000n,"payment"),7000n);
  assert.equal(maximum(STATUS.COMPLETED,10000n,"refund"),0n);
  assert.equal(maximum(STATUS.COMPLETED,12000n,"refund"),2000n);
  assert.equal(maximum(STATUS.PLANNED,-100n,"payment"),0n);
  const started = (status,net,mode) => paymentMaximum({status,agreed_price:"100.00",has_started:1},net,mode);
  assert.equal(started(STATUS.PLANNED,3000n,"payment"),0n);
  assert.equal(started(STATUS.CONFIRMED,10000n,"refund"),0n);
  assert.equal(started(STATUS.CONFIRMED,12000n,"refund"),2000n);
  assert.equal(started(STATUS.CANCELLED,3000n,"refund"),3000n);
  assert.equal(started(STATUS.COMPLETED,3000n,"payment"),7000n);
});

test("full net payment cutoff is exactly the start, excluding free and legacy anomalies", () => {
  const start="2027-01-05 10:00:00";
  const c={status:STATUS.PLANNED,start_sql:start,agreed_price:"100.00"};
  assert(!deadlineDue(c,0n,"2027-01-05 09:59:59"));
  assert(deadlineDue(c,0n,start));
  assert(deadlineDue({...c,status:STATUS.CONFIRMED},9999n,start));
  assert(deadlineDue(c,5000n,"2027-01-05 10:00:01"));
  assert(!deadlineDue(c,10000n,start));
  assert(!deadlineDue(c,10001n,start));
  assert(!deadlineDue(c,-1n,start));
  assert(!deadlineDue({...c,agreed_price:"0.00"},0n,start));
  for (const status of [STATUS.COMPLETED,STATUS.CANCELLED,STATUS.NO_SHOW,STATUS.RESCHEDULED]) {
    assert(!deadlineDue({...c,status},0n,start));
  }
});
