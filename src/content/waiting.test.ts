import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { EXPECT_IDLE_MS, HELD_CALLS_MS, HELD_MS, lastSign, SIGN_MAX_MS, signHolds, UNPROVEN_SIGN_MS, waitedOut } from "./waiting.ts";

const MIN = 60_000;

describe("how long an answer is waited for", () => {
  it("nothing at all after the send: given up after the idle time, not before", () => {
    assert.equal(waitedOut(EXPECT_IDLE_MS, 0, 0, 0), false);
    assert.equal(waitedOut(EXPECT_IDLE_MS + 1, 0, 0, 0), true);
  });

  it("an answer that is still being written long after the send is waited for", () => {
    // sent at 0, the watched part of the page last changed a second ago, 40 minutes in
    const now = 40 * MIN;
    assert.equal(waitedOut(now, 0, now - 1000, 0), false);
    // it stopped changing: the idle time counts from then
    assert.equal(waitedOut(now + EXPECT_IDLE_MS - 1000, 0, now - 1000, 0), false);
    assert.equal(waitedOut(now + EXPECT_IDLE_MS, 0, now - 1000, 0), true);
  });

  it("a page that shows that it writes, with nothing else changing (a model that thinks): waited for", () => {
    const now = 30 * MIN;
    assert.equal(waitedOut(now, 0, 0, now - 500), false);
    // the sign went away 30 minutes in: the idle time counts from then
    assert.equal(waitedOut(now + EXPECT_IDLE_MS + 1, 0, 0, now), true);
  });

  it("a sign of writing that never goes away (a wrong guess) is believed for a limited time", () => {
    const now = SIGN_MAX_MS + EXPECT_IDLE_MS;
    assert.equal(lastSign(0, 0, now), SIGN_MAX_MS);
    assert.equal(waitedOut(now, 0, 0, now), false);
    assert.equal(waitedOut(now + 1, 0, 0, now + 1), true);
    // a change on the page starts that time anew
    assert.equal(waitedOut(now + 1, 0, now - MIN, now + 1), false);
  });

  it("a change from before the send (the exchange before) does not count", () => {
    assert.equal(lastSign(10 * MIN, 2 * MIN, 0), 10 * MIN);
  });
});

describe("the page's sign that it writes", () => {
  const sign = { shown: true, cameAfter: true, shownFor: 0, still: 0, calls: false };

  it("no sign: nothing holds the reply", () => {
    assert.equal(signHolds({ ...sign, shown: false }), false);
  });

  it("a sign that came up after the message went out holds for as long as it shows: a model may think for minutes", () => {
    assert.equal(signHolds({ ...sign, shownFor: 9 * MIN, still: 1000 }), true);
    assert.equal(signHolds({ ...sign, shownFor: 9 * MIN, still: HELD_MS - 1 }), true);
  });

  it("... but not for ever while nothing of the answer moves", () => {
    assert.equal(signHolds({ ...sign, shownFor: HELD_MS, still: HELD_MS }), false);
    // call blocks that stand still are run sooner: the page may have left its sign up
    assert.equal(signHolds({ ...sign, calls: true, shownFor: 5 * MIN, still: HELD_CALLS_MS - 1 }), true);
    assert.equal(signHolds({ ...sign, calls: true, shownFor: 5 * MIN, still: HELD_CALLS_MS }), false);
  });

  it("a sign that was there before the message went out (a wrong guess) holds only briefly", () => {
    assert.equal(signHolds({ ...sign, cameAfter: false, shownFor: UNPROVEN_SIGN_MS - 1 }), true);
    assert.equal(signHolds({ ...sign, cameAfter: false, shownFor: UNPROVEN_SIGN_MS }), false);
    assert.equal(signHolds({ ...sign, cameAfter: false, calls: true, shownFor: 3 * MIN, still: 0 }), false);
  });
});
