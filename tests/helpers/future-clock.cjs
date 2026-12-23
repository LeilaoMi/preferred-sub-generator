"use strict";

// 未来时钟预加载（CI 防时间炸弹门禁）：把 Date.now() 与 new Date() 整体拨快
// FUTURE_CLOCK_DAYS 天（默认 30），再跑全量测试。
//
// 为什么需要：测试夹具把时间写死成「写代码那天」、被测代码却读真实时钟时，
// 当下全绿、夹具一过有效窗口就挂，而且挂的是生产定时任务（Update 的
// Run tests 步骤），不是 PR 检查。本仓已发生两次：
//   - 2026-10-20：NOW 写死 2026-10-13 未传给 snapshotList()，满 7 天过期；
//   - 2026-12-23：P-22 夹具写死 2026-12-20，/sub 只认 3 天内实测，满 3 天过期。
// 拨快 30 天跑一遍，这类夹具在合并前就会红。
//
// 只拨「现在」，不改 Date.parse(显式字符串)：注入了 { now } 的单元测试
// 两边同钟、不受影响；受影响的正是夹具与被测代码时钟不一致的那类。
const days = Number(process.env.FUTURE_CLOCK_DAYS || 30);
if (!Number.isFinite(days) || days <= 0) {
  throw new Error(`FUTURE_CLOCK_DAYS must be a positive number, got ${process.env.FUTURE_CLOCK_DAYS}`);
}
const offsetMs = days * 24 * 60 * 60 * 1000;
const RealDate = Date;

class FutureDate extends RealDate {
  constructor(...args) {
    super(...(args.length ? args : [RealDate.now() + offsetMs]));
  }

  static now() {
    return RealDate.now() + offsetMs;
  }
}

global.Date = FutureDate;
