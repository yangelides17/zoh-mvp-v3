/**
 * #345: Checkpoint command parsing tests.
 */
import { describe, expect, it } from "vitest";
import { parseCheckpointCommand, mightBeCheckpointCommand } from "../src/checkpoint/commands.js";

const exists = (name: string) => ["george-week1", "staging-fresh"].includes(name);

describe("checkpoint command parsing", () => {
  it("save <name> is parsed", () => {
    expect(parseCheckpointCommand("save george-week1", exists)).toEqual({ kind: "save", name: "george-week1" });
    expect(parseCheckpointCommand("Save MyCheckpoint", exists)).toEqual({ kind: "save", name: "mycheckpoint" });
  });

  it("save me some time reaches the coach", () => {
    expect(parseCheckpointCommand("save me some time", exists)).toBeUndefined();
  });

  it("load <name> triggers only when name exists", () => {
    expect(parseCheckpointCommand("load george-week1", exists)).toEqual({ kind: "load", name: "george-week1" });
    expect(parseCheckpointCommand("load home", exists)).toEqual({ kind: "load", name: "home" });
  });

  it("load the dishwasher reaches the coach", () => {
    expect(parseCheckpointCommand("load the dishwasher", exists)).toBeUndefined();
  });

  it("load <nonexistent> reaches the coach", () => {
    expect(parseCheckpointCommand("load foo", exists)).toBeUndefined();
  });

  it("clock real is parsed", () => {
    expect(parseCheckpointCommand("clock real", exists)).toEqual({ kind: "clock_real" });
    expect(parseCheckpointCommand("Clock Real", exists)).toEqual({ kind: "clock_real" });
  });

  it("checkpoint / checkpoints are parsed", () => {
    expect(parseCheckpointCommand("checkpoint", exists)).toEqual({ kind: "checkpoint" });
    expect(parseCheckpointCommand("checkpoints", exists)).toEqual({ kind: "checkpoints" });
  });

  it("ordinary texts are not commands", () => {
    expect(parseCheckpointCommand("I loaded the dishwasher", exists)).toBeUndefined();
    expect(parseCheckpointCommand("can you save this for later", exists)).toBeUndefined();
    expect(parseCheckpointCommand("check", exists)).toBeUndefined();
    expect(parseCheckpointCommand("hello", exists)).toBeUndefined();
  });

  it("mightBeCheckpointCommand is a quick filter", () => {
    expect(mightBeCheckpointCommand("save foo")).toBe(true);
    expect(mightBeCheckpointCommand("load bar")).toBe(true);
    expect(mightBeCheckpointCommand("clock real")).toBe(true);
    expect(mightBeCheckpointCommand("checkpoint")).toBe(true);
    expect(mightBeCheckpointCommand("checkpoints")).toBe(true);
    expect(mightBeCheckpointCommand("hello")).toBe(false);
    expect(mightBeCheckpointCommand("I loaded the dishwasher")).toBe(false);
    expect(mightBeCheckpointCommand("save me some time")).toBe(false);
  });
});
