/**
 * Generates simulated photos for the persona to send through the pipeline.
 * Uses `sharp` to create images that Claude vision can read.
 */

import sharp from "sharp";

export type ImageKind = "valid_proof" | "weak_proof" | "unrelated";

// ---- Activity detection and parsing ----

type ActivityType = "gym" | "running" | "language" | "generic";

interface GymActivity { type: "gym"; exercises: { name: string; sets: string; weight: string }[]; duration: string }
interface RunningActivity { type: "running"; distance: string; pace: string; duration: string; hr: string }
interface LanguageActivity { type: "language"; app: string; streak: string; xp: string; lesson: string }
interface GenericActivity { type: "generic"; summary: string; duration: string }
type ParsedActivity = GymActivity | RunningActivity | LanguageActivity | GenericActivity;

function detectActivity(description: string): ActivityType {
  const d = description.toLowerCase();
  if (/\b(duolingo|spanish|lesson|streak|xp|language)\b/.test(d)) return "language";
  if (/\b(run|jog|5k|10k|mile|pace|elliptical|cardio|zone\s*2?|garmin|strava|nike run)\b/.test(d)) return "running";
  if (/\b(bench|squat|gym|strength|workout|sets|reps|deadlift|press|pulldown|row|curl|dumbbell|barbell)\b/.test(d)) return "gym";
  return "generic";
}

function parseGym(description: string): GymActivity {
  const exercises: { name: string; sets: string; weight: string }[] = [];
  // Try to extract exercise names from the description
  const exNames = description.match(/\b(bench\s*press|squat|deadlift|lat\s*pulldown|dumbbell\s*row|leg\s*press|overhead\s*press|curl|row|pulldown|press|lunge)\b/gi) ?? [];
  const setsMatch = description.match(/(\d+)\s*(?:x|×)\s*(\d+)/i);
  const weightMatch = description.match(/(\d+)\s*(?:lb|lbs|kg|pounds)/i);
  const durationMatch = description.match(/(\d+)\s*min/i);

  const setStr = setsMatch ? `${setsMatch[1]} × ${setsMatch[2]}` : "3 × 10";
  const weightStr = weightMatch ? `${weightMatch[1]} lb` : "";

  if (exNames.length > 0) {
    const seen = new Set<string>();
    for (const name of exNames) {
      const capitalized = name.replace(/\b\w/g, (c) => c.toUpperCase());
      if (seen.has(capitalized.toLowerCase())) continue;
      seen.add(capitalized.toLowerCase());
      exercises.push({ name: capitalized, sets: setStr, weight: weightStr || `${30 + seen.size * 10} lb` });
    }
  } else {
    // Default gym exercises when nothing specific mentioned
    exercises.push(
      { name: "Bench Press", sets: setStr, weight: weightStr || "45 lb" },
      { name: "Barbell Squat", sets: setStr, weight: weightStr || "65 lb" },
      { name: "Lat Pulldown", sets: setStr, weight: "50 lb" },
    );
  }

  return { type: "gym", exercises, duration: durationMatch ? `${durationMatch[1]}:00` : "42:15" };
}

function parseRunning(description: string): RunningActivity {
  const distMatch = description.match(/([\d.]+)\s*(?:miles?|mi|km|k\b|5k|10k)/i);
  const paceMatch = description.match(/(\d+:\d+)\s*(?:\/mi|pace|min\/mi)/i);
  const durationMatch = description.match(/(\d+)\s*min/i);
  const hrMatch = description.match(/(\d{2,3})\s*(?:bpm|hr\b|heart\s*rate)/i) ?? description.match(/(?:hr|heart\s*rate)\s*(?:average\s*)?(\d{2,3})/i);
  const zoneMatch = description.match(/zone\s*(\d)/i);

  return {
    type: "running",
    distance: distMatch ? distMatch[1]! : "3.2",
    pace: paceMatch ? paceMatch[1]! : "9:45",
    duration: durationMatch ? `${durationMatch[1]}:00` : "31:12",
    hr: hrMatch ? `${hrMatch[1]} bpm` : (zoneMatch ? `Zone ${zoneMatch[1]}` : "142 bpm"),
  };
}

function parseLanguage(description: string): LanguageActivity {
  const streakMatch = description.match(/(\d+)\s*(?:day)?\s*streak/i);
  const xpMatch = description.match(/(\d+)\s*xp/i);
  const lessonMatch = description.match(/lesson[:\s]*["']?([^"'\n,]+)/i);
  const appMatch = /duolingo/i.test(description) ? "Duolingo" : "Language App";

  return {
    type: "language",
    app: appMatch,
    streak: streakMatch ? `${streakMatch[1]}` : "14",
    xp: xpMatch ? `${xpMatch[1]}` : "120",
    lesson: lessonMatch ? lessonMatch[1]!.trim() : "Daily Practice",
  };
}

function parseGeneric(description: string): GenericActivity {
  const durationMatch = description.match(/(\d+)\s*min/i);
  // Grab a short summary: first ~40 chars of the description, cleaned up
  const summary = description.replace(/\s+/g, " ").trim().slice(0, 50) || "Activity Complete";

  return { type: "generic", summary, duration: durationMatch ? `${durationMatch[1]} min` : "" };
}

function parseActivity(description: string): ParsedActivity {
  const actType = detectActivity(description);
  switch (actType) {
    case "gym": return parseGym(description);
    case "running": return parseRunning(description);
    case "language": return parseLanguage(description);
    case "generic": return parseGeneric(description);
  }
}

// ---- SVG rendering per activity type ----

function gymSvg(a: GymActivity): string {
  const width = 390;
  const height = 844;
  const exercises = a.exercises.slice(0, 5); // at most 5 rows
  const rows = exercises
    .map(
      (ex, i) => `
    <rect x="20" y="${200 + i * 110}" width="350" height="90" rx="12" fill="#1a1a2e"/>
    <circle cx="50" cy="${230 + i * 110}" r="14" fill="#4ecca3"/>
    <text x="50" y="${235 + i * 110}" font-family="Arial,Helvetica" font-size="14" fill="#1a1a2e" text-anchor="middle" font-weight="bold">✓</text>
    <text x="78" y="${232 + i * 110}" font-family="Arial,Helvetica" font-size="17" fill="#e8e8e8" font-weight="bold">${ex.name}</text>
    <text x="78" y="${258 + i * 110}" font-family="Arial,Helvetica" font-size="14" fill="#8b8b9e">${ex.sets} · ${ex.weight}</text>
    <rect x="300" y="${220 + i * 110}" width="50" height="24" rx="6" fill="#4ecca3" opacity="0.2"/>
    <text x="325" y="${237 + i * 110}" font-family="Arial,Helvetica" font-size="12" fill="#4ecca3" text-anchor="middle">Done</text>
  `,
    )
    .join("");

  return `
    <svg width="${width}" height="${height}" xmlns="http://www.w3.org/2000/svg">
      <rect width="${width}" height="${height}" fill="#0f0f23"/>
      <text x="20" y="50" font-family="Arial,Helvetica" font-size="15" fill="#ffffff" font-weight="bold">9:41</text>
      <text x="340" y="50" font-family="Arial,Helvetica" font-size="13" fill="#ffffff">87%</text>
      <text x="20" y="100" font-family="Arial,Helvetica" font-size="28" fill="#ffffff" font-weight="bold">Today's Workout</text>
      <text x="20" y="130" font-family="Arial,Helvetica" font-size="15" fill="#8b8b9e">Strength Session</text>
      <rect x="20" y="150" width="350" height="30" rx="8" fill="#1a1a2e"/>
      <rect x="20" y="150" width="280" height="30" rx="8" fill="#4ecca3" opacity="0.3"/>
      <text x="195" y="170" font-family="Arial,Helvetica" font-size="13" fill="#4ecca3" text-anchor="middle">${a.duration} elapsed</text>
      ${rows}
      <rect x="20" y="${200 + exercises.length * 110 + 10}" width="350" height="60" rx="12" fill="#4ecca3"/>
      <text x="195" y="${200 + exercises.length * 110 + 42}" font-family="Arial,Helvetica" font-size="16" fill="#0f0f23" text-anchor="middle" font-weight="bold">Workout Complete — ${exercises.length}/${exercises.length} exercises</text>
      <rect x="0" y="${height - 60}" width="${width}" height="60" fill="#1a1a2e"/>
      <text x="65" y="${height - 25}" font-family="Arial,Helvetica" font-size="11" fill="#8b8b9e" text-anchor="middle">Home</text>
      <text x="195" y="${height - 25}" font-family="Arial,Helvetica" font-size="11" fill="#4ecca3" text-anchor="middle">Workout</text>
      <text x="325" y="${height - 25}" font-family="Arial,Helvetica" font-size="11" fill="#8b8b9e" text-anchor="middle">Profile</text>
    </svg>
  `;
}

function runningSvg(a: RunningActivity): string {
  const width = 390;
  const height = 844;
  return `
    <svg width="${width}" height="${height}" xmlns="http://www.w3.org/2000/svg">
      <rect width="${width}" height="${height}" fill="#0a0a1a"/>
      <text x="20" y="50" font-family="Arial,Helvetica" font-size="15" fill="#ffffff" font-weight="bold">9:41</text>
      <text x="340" y="50" font-family="Arial,Helvetica" font-size="13" fill="#ffffff">87%</text>
      <!-- App header -->
      <text x="20" y="100" font-family="Arial,Helvetica" font-size="22" fill="#ffffff" font-weight="bold">Run Complete</text>
      <text x="20" y="125" font-family="Arial,Helvetica" font-size="14" fill="#8b8b9e">Today's Session</text>
      <!-- Map placeholder -->
      <rect x="20" y="150" width="350" height="180" rx="12" fill="#1a2a3a"/>
      <path d="M 60 280 Q 120 200 180 260 Q 240 320 300 220 Q 340 180 350 190" stroke="#00d4ff" stroke-width="3" fill="none"/>
      <circle cx="60" cy="280" r="6" fill="#00ff88"/>
      <circle cx="350" cy="190" r="6" fill="#ff4444"/>
      <!-- Stats -->
      <rect x="20" y="350" width="170" height="100" rx="12" fill="#1a1a2e"/>
      <text x="105" y="385" font-family="Arial,Helvetica" font-size="14" fill="#8b8b9e" text-anchor="middle">Distance</text>
      <text x="105" y="425" font-family="Arial,Helvetica" font-size="32" fill="#00d4ff" text-anchor="middle" font-weight="bold">${a.distance}</text>
      <text x="105" y="445" font-family="Arial,Helvetica" font-size="12" fill="#8b8b9e" text-anchor="middle">mi</text>
      <rect x="200" y="350" width="170" height="100" rx="12" fill="#1a1a2e"/>
      <text x="285" y="385" font-family="Arial,Helvetica" font-size="14" fill="#8b8b9e" text-anchor="middle">Duration</text>
      <text x="285" y="425" font-family="Arial,Helvetica" font-size="32" fill="#00d4ff" text-anchor="middle" font-weight="bold">${a.duration}</text>
      <rect x="20" y="470" width="170" height="100" rx="12" fill="#1a1a2e"/>
      <text x="105" y="505" font-family="Arial,Helvetica" font-size="14" fill="#8b8b9e" text-anchor="middle">Avg Pace</text>
      <text x="105" y="545" font-family="Arial,Helvetica" font-size="32" fill="#00d4ff" text-anchor="middle" font-weight="bold">${a.pace}</text>
      <text x="105" y="565" font-family="Arial,Helvetica" font-size="12" fill="#8b8b9e" text-anchor="middle">/mi</text>
      <rect x="200" y="470" width="170" height="100" rx="12" fill="#1a1a2e"/>
      <text x="285" y="505" font-family="Arial,Helvetica" font-size="14" fill="#8b8b9e" text-anchor="middle">Avg HR</text>
      <text x="285" y="545" font-family="Arial,Helvetica" font-size="32" fill="#ff6b6b" text-anchor="middle" font-weight="bold">${a.hr}</text>
      <!-- Bottom nav -->
      <rect x="0" y="${height - 60}" width="${width}" height="60" fill="#1a1a2e"/>
      <text x="65" y="${height - 25}" font-family="Arial,Helvetica" font-size="11" fill="#8b8b9e" text-anchor="middle">Feed</text>
      <text x="195" y="${height - 25}" font-family="Arial,Helvetica" font-size="11" fill="#00d4ff" text-anchor="middle">Activity</text>
      <text x="325" y="${height - 25}" font-family="Arial,Helvetica" font-size="11" fill="#8b8b9e" text-anchor="middle">Profile</text>
    </svg>
  `;
}

function languageSvg(a: LanguageActivity): string {
  const width = 390;
  const height = 844;
  return `
    <svg width="${width}" height="${height}" xmlns="http://www.w3.org/2000/svg">
      <rect width="${width}" height="${height}" fill="#58cc02"/>
      <text x="20" y="50" font-family="Arial,Helvetica" font-size="15" fill="#ffffff" font-weight="bold">9:41</text>
      <text x="340" y="50" font-family="Arial,Helvetica" font-size="13" fill="#ffffff">87%</text>
      <!-- Card -->
      <rect x="20" y="80" width="350" height="680" rx="20" fill="#ffffff"/>
      <!-- App icon -->
      <circle cx="195" cy="160" r="45" fill="#58cc02"/>
      <text x="195" y="175" font-family="Arial,Helvetica" font-size="36" fill="#ffffff" text-anchor="middle" font-weight="bold">${a.app.charAt(0)}</text>
      <!-- Title -->
      <text x="195" y="240" font-family="Arial,Helvetica" font-size="24" fill="#333333" text-anchor="middle" font-weight="bold">${a.app}</text>
      <text x="195" y="270" font-family="Arial,Helvetica" font-size="16" fill="#999999" text-anchor="middle">Lesson Complete!</text>
      <!-- Lesson name -->
      <rect x="50" y="300" width="290" height="50" rx="12" fill="#f7f7f7"/>
      <text x="195" y="332" font-family="Arial,Helvetica" font-size="16" fill="#333333" text-anchor="middle" font-weight="bold">${a.lesson}</text>
      <!-- Streak -->
      <rect x="50" y="380" width="135" height="100" rx="12" fill="#fff3e0"/>
      <text x="117" y="420" font-family="Arial,Helvetica" font-size="36" fill="#ff9800" text-anchor="middle" font-weight="bold">${a.streak}</text>
      <text x="117" y="460" font-family="Arial,Helvetica" font-size="14" fill="#ff9800" text-anchor="middle">day streak</text>
      <!-- XP -->
      <rect x="205" y="380" width="135" height="100" rx="12" fill="#e8f5e9"/>
      <text x="272" y="420" font-family="Arial,Helvetica" font-size="36" fill="#4caf50" text-anchor="middle" font-weight="bold">${a.xp}</text>
      <text x="272" y="460" font-family="Arial,Helvetica" font-size="14" fill="#4caf50" text-anchor="middle">XP earned</text>
      <!-- Progress bar -->
      <text x="50" y="530" font-family="Arial,Helvetica" font-size="14" fill="#999999">Today's Progress</text>
      <rect x="50" y="545" width="290" height="12" rx="6" fill="#e0e0e0"/>
      <rect x="50" y="545" width="290" height="12" rx="6" fill="#58cc02"/>
      <text x="195" y="585" font-family="Arial,Helvetica" font-size="16" fill="#58cc02" text-anchor="middle" font-weight="bold">Daily goal reached!</text>
      <!-- Bottom nav -->
      <rect x="0" y="${height - 60}" width="${width}" height="60" fill="#ffffff"/>
      <text x="65" y="${height - 25}" font-family="Arial,Helvetica" font-size="11" fill="#999999" text-anchor="middle">Learn</text>
      <text x="195" y="${height - 25}" font-family="Arial,Helvetica" font-size="11" fill="#58cc02" text-anchor="middle">Practice</text>
      <text x="325" y="${height - 25}" font-family="Arial,Helvetica" font-size="11" fill="#999999" text-anchor="middle">Profile</text>
    </svg>
  `;
}

function genericSvg(a: GenericActivity): string {
  const width = 390;
  const height = 844;
  const durationLine = a.duration ? `<text x="195" y="490" font-family="Arial,Helvetica" font-size="22" fill="#8b8b9e" text-anchor="middle">${a.duration}</text>` : "";
  return `
    <svg width="${width}" height="${height}" xmlns="http://www.w3.org/2000/svg">
      <rect width="${width}" height="${height}" fill="#0f0f23"/>
      <text x="20" y="50" font-family="Arial,Helvetica" font-size="15" fill="#ffffff" font-weight="bold">9:41</text>
      <text x="340" y="50" font-family="Arial,Helvetica" font-size="13" fill="#ffffff">87%</text>
      <!-- Large check mark -->
      <circle cx="195" cy="340" r="80" fill="#1a1a2e"/>
      <circle cx="195" cy="340" r="70" fill="#4ecca3" opacity="0.2"/>
      <text x="195" y="365" font-family="Arial,Helvetica" font-size="60" fill="#4ecca3" text-anchor="middle">✓</text>
      <text x="195" y="455" font-family="Arial,Helvetica" font-size="26" fill="#ffffff" text-anchor="middle" font-weight="bold">Activity Complete</text>
      ${durationLine}
      <text x="195" y="540" font-family="Arial,Helvetica" font-size="15" fill="#8b8b9e" text-anchor="middle">${a.summary.slice(0, 45)}</text>
      <rect x="0" y="${height - 60}" width="${width}" height="60" fill="#1a1a2e"/>
    </svg>
  `;
}

/** Creates a simulated proof screenshot based on the description's activity type. */
async function validProof(description: string): Promise<Buffer> {
  const activity = parseActivity(description);
  let svg: string;
  switch (activity.type) {
    case "gym": svg = gymSvg(activity); break;
    case "running": svg = runningSvg(activity); break;
    case "language": svg = languageSvg(activity); break;
    case "generic": svg = genericSvg(activity); break;
  }
  return sharp(Buffer.from(svg)).png().toBuffer();
}

/** Applies heavy blur to make a weak/blurry proof photo. */
async function weakProof(description: string): Promise<Buffer> {
  const base = await validProof(description);
  // Heavy blur + crop to 30% of frame
  const blurred = await sharp(base).blur(15).toBuffer();
  const meta = await sharp(blurred).metadata();
  const w = meta.width ?? 390;
  const h = meta.height ?? 844;
  return sharp(blurred)
    .extract({ left: Math.floor(w * 0.35), top: Math.floor(h * 0.3), width: Math.floor(w * 0.3), height: Math.floor(h * 0.4) })
    .resize(390, 844, { fit: "fill" })
    .png()
    .toBuffer();
}

/** Generates a plausible non-workout scene (food, coffee, etc.). */
async function unrelatedImage(description: string): Promise<Buffer> {
  const width = 390;
  const height = 520;

  // Pick a scene based on the description
  const isBrunch = /brunch|food|plate/i.test(description);
  const isCoffee = /coffee|latte|cup/i.test(description);

  let svg: string;
  if (isBrunch) {
    svg = `
      <svg width="${width}" height="${height}" xmlns="http://www.w3.org/2000/svg">
        <!-- Warm cafe background -->
        <rect width="${width}" height="${height}" fill="#f5e6d3"/>
        <!-- Table -->
        <rect x="0" y="200" width="${width}" height="320" fill="#d4a574" rx="0"/>
        <!-- Plate -->
        <ellipse cx="195" cy="350" rx="130" ry="110" fill="#ffffff" stroke="#e0e0e0" stroke-width="2"/>
        <ellipse cx="195" cy="350" rx="120" ry="100" fill="#fafafa"/>
        <!-- Eggs -->
        <ellipse cx="160" cy="320" rx="35" ry="25" fill="#ffd700"/>
        <ellipse cx="160" cy="318" rx="20" ry="14" fill="#ff8c00"/>
        <!-- Toast -->
        <rect x="210" y="300" width="70" height="45" rx="5" fill="#c8a06e" transform="rotate(-10 245 322)"/>
        <rect x="215" y="305" width="60" height="35" rx="3" fill="#deb887" transform="rotate(-10 245 322)"/>
        <!-- Avocado -->
        <ellipse cx="170" cy="380" rx="30" ry="20" fill="#6b8e23"/>
        <ellipse cx="170" cy="378" rx="20" ry="12" fill="#9acd32"/>
        <!-- Coffee cup -->
        <ellipse cx="320" cy="260" rx="35" ry="30" fill="#ffffff" stroke="#e0e0e0" stroke-width="2"/>
        <ellipse cx="320" cy="258" rx="30" ry="25" fill="#4a2c10"/>
        <!-- Latte art circle -->
        <ellipse cx="320" cy="256" rx="15" ry="12" fill="#c8a06e" opacity="0.6"/>
        <!-- Glass of juice -->
        <rect x="40" y="230" width="40" height="70" rx="5" fill="rgba(255,165,0,0.4)"/>
        <rect x="42" y="232" width="36" height="66" rx="4" fill="#ffa500" opacity="0.6"/>
        <!-- Fork -->
        <rect x="80" y="310" width="3" height="90" fill="#c0c0c0" transform="rotate(-15 81 355)"/>
        <!-- Napkin -->
        <rect x="60" y="400" width="60" height="50" rx="3" fill="#ffffff" opacity="0.8"/>
      </svg>
    `;
  } else if (isCoffee) {
    svg = `
      <svg width="${width}" height="${height}" xmlns="http://www.w3.org/2000/svg">
        <rect width="${width}" height="${height}" fill="#2c1810"/>
        <!-- Desk -->
        <rect x="0" y="250" width="${width}" height="270" fill="#5c3a21"/>
        <!-- Coffee cup from above -->
        <ellipse cx="195" cy="350" rx="80" ry="75" fill="#ffffff" stroke="#d0d0d0" stroke-width="3"/>
        <ellipse cx="195" cy="348" rx="70" ry="65" fill="#3c1a0a"/>
        <!-- Latte art -->
        <ellipse cx="195" cy="345" rx="35" ry="30" fill="#8b6914" opacity="0.5"/>
        <ellipse cx="195" cy="335" rx="15" ry="20" fill="#a07828" opacity="0.4"/>
        <!-- Handle -->
        <path d="M 270 335 Q 300 335 300 360 Q 300 385 270 385" stroke="#d0d0d0" stroke-width="8" fill="none"/>
        <!-- Laptop edge -->
        <rect x="0" y="250" width="390" height="8" rx="2" fill="#808080"/>
        <!-- Book -->
        <rect x="280" y="290" width="80" height="110" rx="3" fill="#2d5a1e" transform="rotate(15 320 345)"/>
      </svg>
    `;
  } else {
    // City/sunset scene
    svg = `
      <svg width="${width}" height="${height}" xmlns="http://www.w3.org/2000/svg">
        <!-- Sky gradient via stacked rects -->
        <rect width="${width}" height="260" fill="#ff6b35"/>
        <rect width="${width}" height="180" fill="#ff8c5a"/>
        <rect width="${width}" height="100" fill="#ffb088"/>
        <!-- Sun -->
        <circle cx="300" cy="180" r="40" fill="#ffe066" opacity="0.8"/>
        <!-- Buildings -->
        <rect x="20" y="200" width="40" height="320" fill="#1a1a2e"/>
        <rect x="70" y="240" width="50" height="280" fill="#2a2a4e"/>
        <rect x="130" y="180" width="35" height="340" fill="#1a1a2e"/>
        <rect x="175" y="220" width="60" height="300" fill="#2a2a4e"/>
        <rect x="250" y="260" width="45" height="260" fill="#1a1a2e"/>
        <rect x="310" y="200" width="50" height="320" fill="#2a2a4e"/>
        <!-- Windows -->
        ${Array.from({ length: 20 }, () => {
          const x = 25 + Math.floor(Math.random() * 340);
          const y = 220 + Math.floor(Math.random() * 240);
          return `<rect x="${x}" y="${y}" width="6" height="8" fill="#ffe066" opacity="${0.3 + Math.random() * 0.5}"/>`;
        }).join("")}
        <!-- Water -->
        <rect x="0" y="440" width="${width}" height="80" fill="#1a3a5c" opacity="0.6"/>
      </svg>
    `;
  }

  return sharp(Buffer.from(svg)).png().toBuffer();
}

/** Generate an image for the given kind and description. Returns PNG bytes. */
export async function generateImage(
  kind: ImageKind,
  description: string,
): Promise<Buffer> {
  switch (kind) {
    case "valid_proof":
      return validProof(description);
    case "weak_proof":
      return weakProof(description);
    case "unrelated":
      return unrelatedImage(description);
  }
}
