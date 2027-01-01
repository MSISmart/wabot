import { describe, it, expect } from "vitest";
import { addMonths, lessonBlockers, parseBirthDate, studentWhy, testBlockers, type Facts, type Rules } from "@/driving/readiness";

const rules: Rules = { minLessons: 28, requireInternalTest: true, theoryBeforeLessons: false, termsVersion: null };
const ok: Facts = { approved: true, licensed: false, termsVersion: "", hadLesson: false, birthDate: "2009-01-15", medicalSeenAt: "2026-12-01", medicalDate: "2026-11-20", theoryDate: "2026-12-10", schoolRegisteredAt: "2026-12-12", confirmedUnits: 28, internalTestPassedAt: "2027-02-01", feePaidAt: "2027-01-20" };
const codes = (bs: { code: string }[]) => bs.map((b) => b.code);

describe("before a lesson", () => {
  it("everything in place: nothing blocks", () => expect(lessonBlockers(ok, "2027-03-01", rules)).toEqual([]));
  it("the age is checked on the day of the lesson: the day before 16.5 is blocked, the day itself is allowed", () => {
    const f = { ...ok, birthDate: "2010-07-10" };
    expect(codes(lessonBlockers(f, "2027-01-09", rules))).toEqual(["too_young"]);
    expect(lessonBlockers(f, "2027-01-10", rules)).toEqual([]);
  });
  it("born on the 31st: opens on the 1st, a day late and never a day early", () => {
    expect(addMonths("2010-08-31", 198)).toBe("2027-03-01");
    expect(codes(lessonBlockers({ ...ok, birthDate: "2010-08-31" }, "2027-02-28", rules))).toEqual(["too_young"]);
  });
  it("no birth date or a broken one blocks", () => {
    expect(codes(lessonBlockers({ ...ok, birthDate: null }, "2027-03-01", rules))).toEqual(["birth_missing"]);
    expect(codes(lessonBlockers({ ...ok, birthDate: "2010-02-30" }, "2027-03-01", rules))).toEqual(["birth_missing"]);
  });
  it("without the instructor's own mark on the ministry message there is no lesson", () => {
    expect(codes(lessonBlockers({ ...ok, medicalSeenAt: null }, "2027-03-01", rules))).toEqual(["medical_missing"]);
  });
  it("a medical approval is valid for five years", () => {
    expect(lessonBlockers({ ...ok, medicalDate: "2022-03-02" }, "2027-03-01", rules)).toEqual([]);
    expect(codes(lessonBlockers({ ...ok, medicalDate: "2022-03-01" }, "2027-03-01", rules))).toEqual(["medical_expired"]);
  });
  it("theory first is a setting, because the official pages disagree", () => {
    const f = { ...ok, theoryDate: null };
    expect(lessonBlockers(f, "2027-03-01", rules)).toEqual([]);
    expect(codes(lessonBlockers(f, "2027-03-01", { ...rules, theoryBeforeLessons: true }))).toEqual(["theory_missing"]);
  });
});

describe("before a test", () => {
  it("everything in place: nothing blocks", () => expect(testBlockers(ok, "2027-03-01", rules)).toEqual([]));
  it("each missing condition is named, one by one", () => {
    const one = (p: Partial<Facts>) => codes(testBlockers({ ...ok, ...p }, "2027-03-01", rules));
    expect(one({ confirmedUnits: 27.5 })).toEqual(["lessons"]);
    expect(one({ theoryDate: null })).toEqual(["theory_missing"]);
    expect(one({ theoryDate: "2022-03-01" })).toEqual(["theory_expired"]);
    expect(one({ schoolRegisteredAt: null })).toEqual(["not_registered"]);
    expect(one({ internalTestPassedAt: null })).toEqual(["internal_test"]);
    expect(one({ feePaidAt: null })).toEqual(["fee"]);
    expect(one({ medicalSeenAt: null })).toEqual(["medical_missing"]);
  });
  it("16 and 9 months for the test, not 16.5", () => {
    const f = { ...ok, birthDate: "2010-06-10" };
    expect(lessonBlockers(f, "2027-03-09", rules)).toEqual([]);
    expect(codes(testBlockers(f, "2027-03-09", rules))).toEqual(["too_young"]);
    expect(testBlockers(f, "2027-03-10", rules)).toEqual([]);
  });
  it("the internal test can be switched off if the ministry cancels it", () => {
    expect(testBlockers({ ...ok, internalTestPassedAt: null }, "2027-03-01", { ...rules, requireInternalTest: false })).toEqual([]);
  });
});

describe("birth dates as people write them", () => {
  const T = "2027-01-01";
  it("common forms, day before month", () => {
    for (const t of ["5.3.2010", "05/03/10", "נולדתי ב-5.3.2010", "5 במרץ 2010", "5 מרס 2010", "2010-03-05"]) expect(parseBirthDate(t, T)).toBe("2010-03-05");
    expect(parseBirthDate("1.1.98", T)).toBe("1998-01-01");
  });
  it("anything else is asked again, not guessed", () => {
    for (const t of ["31.2.2010", "5.13.2010", "1.1.2027", "5.3", "היי מה קורה?", "0521234567", "12345678"]) expect(parseBirthDate(t, T)).toBe(null);
  });
});

describe("what the student hears", () => {
  it("the exact date they may start, and never that they are approved", () => {
    const why = studentWhy(lessonBlockers({ ...ok, birthDate: "2010-08-20" }, "2027-01-10", rules));
    expect(why.includes("20.2.2027")).toBe(true);
    expect(/אושרת|מאושר/.test(why)).toBe(false);
  });
});

describe("approval and terms", () => {
  const withTerms = { ...rules, termsVersion: "v2" };
  it("a student the instructor didn't approve has no lessons, whatever else is in place", () => {
    expect(codes(lessonBlockers({ ...ok, approved: false }, "2027-03-01", rules))).toEqual(["not_approved"]);
    expect(codes(testBlockers({ ...ok, approved: false }, "2027-03-01", rules))).toEqual(["not_approved"]);
  });
  it("terms are accepted before the first lesson, in the version that is valid now", () => {
    expect(codes(lessonBlockers(ok, "2027-03-01", withTerms))).toEqual(["terms_missing"]);
    expect(codes(lessonBlockers({ ...ok, termsVersion: "v1" }, "2027-03-01", withTerms))).toEqual(["terms_missing"]);
    expect(lessonBlockers({ ...ok, termsVersion: "v2" }, "2027-03-01", withTerms)).toEqual([]);
  });
  it("new terms don't stop someone in the middle of learning", () => expect(lessonBlockers({ ...ok, hadLesson: true }, "2027-03-01", withTerms)).toEqual([]));
  it("someone who already has a licence is not a learner", () => expect(lessonBlockers({ ...ok, licensed: true, medicalSeenAt: null, birthDate: null }, "2027-03-01", rules)).toEqual([]));
});
