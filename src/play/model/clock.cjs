'use strict';

// Детерминированные часы для L0/unit-тестов модели. Никаких реальных таймеров:
// все deadline проверяются явными вызовами poll()/методов при выданном now.
class ManualClock {
  constructor(start = 0) {
    if (!Number.isFinite(start)) throw new TypeError('ManualClock requires a finite start');
    this.value = start;
  }
  now() {
    return this.value;
  }
  set(ms) {
    if (!Number.isFinite(ms)) throw new TypeError('ManualClock.set requires a finite time');
    this.value = ms;
    return this.value;
  }
  advance(ms) {
    if (!Number.isFinite(ms) || ms < 0) throw new TypeError('ManualClock.advance requires ms >= 0');
    this.value += ms;
    return this.value;
  }
}

function createManualClock(start = 0) {
  return new ManualClock(start);
}

module.exports = {ManualClock, createManualClock};
