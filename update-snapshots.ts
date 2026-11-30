import { FIXED_INSTRUCTIONS, fullVoiceInstructions } from "../src/coach/prompt.js";
import { writeFileSync } from "fs";
writeFileSync("test/snapshots/instructions-fixed.txt", FIXED_INSTRUCTIONS);
writeFileSync("test/snapshots/instructions-full.txt", fullVoiceInstructions());
console.log("Snapshots updated");
