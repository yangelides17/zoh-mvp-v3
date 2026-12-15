/**
 * Generates simulated photos for the persona to send through the pipeline.
 * Uses `sharp` to create images that Claude vision can read.
 */

import sharp from "sharp";

export type ImageKind = "valid_proof" | "weak_proof" | "unrelated";

/** Creates a simulated workout app screenshot with readable exercise text. */
async function validProof(description: string): Promise<Buffer> {
  // iPhone-ish aspect ratio
  const width = 390;
  const height = 844;

  // Parse the description for exercise details, or use defaults
  const exercises = [
    { name: "Bench Press", sets: "3 × 10", weight: "45 lb" },
    { name: "Barbell Squat", sets: "3 × 10", weight: "65 lb" },
    { name: "Lat Pulldown", sets: "3 × 12", weight: "50 lb" },
    { name: "Dumbbell Row", sets: "3 × 10", weight: "20 lb" },
    { name: "Leg Press", sets: "3 × 12", weight: "90 lb" },
  ];

  // Build an SVG that looks like a workout tracker app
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

  const svg = `
    <svg width="${width}" height="${height}" xmlns="http://www.w3.org/2000/svg">
      <rect width="${width}" height="${height}" fill="#0f0f23"/>

      <!-- Status bar -->
      <text x="20" y="50" font-family="Arial,Helvetica" font-size="15" fill="#ffffff" font-weight="bold">9:41</text>
      <text x="340" y="50" font-family="Arial,Helvetica" font-size="13" fill="#ffffff">87%</text>

      <!-- Header -->
      <text x="20" y="100" font-family="Arial,Helvetica" font-size="28" fill="#ffffff" font-weight="bold">Today's Workout</text>
      <text x="20" y="130" font-family="Arial,Helvetica" font-size="15" fill="#8b8b9e">Day 1 — Push / Pull / Legs</text>

      <!-- Timer bar -->
      <rect x="20" y="150" width="350" height="30" rx="8" fill="#1a1a2e"/>
      <rect x="20" y="150" width="280" height="30" rx="8" fill="#4ecca3" opacity="0.3"/>
      <text x="195" y="170" font-family="Arial,Helvetica" font-size="13" fill="#4ecca3" text-anchor="middle">42:15 elapsed</text>

      ${rows}

      <!-- Bottom summary -->
      <rect x="20" y="${200 + exercises.length * 110 + 10}" width="350" height="60" rx="12" fill="#4ecca3"/>
      <text x="195" y="${200 + exercises.length * 110 + 42}" font-family="Arial,Helvetica" font-size="16" fill="#0f0f23" text-anchor="middle" font-weight="bold">Workout Complete — 5/5 exercises</text>

      <!-- Bottom nav -->
      <rect x="0" y="${height - 60}" width="${width}" height="60" fill="#1a1a2e"/>
      <text x="65" y="${height - 25}" font-family="Arial,Helvetica" font-size="11" fill="#8b8b9e" text-anchor="middle">Home</text>
      <text x="195" y="${height - 25}" font-family="Arial,Helvetica" font-size="11" fill="#4ecca3" text-anchor="middle">Workout</text>
      <text x="325" y="${height - 25}" font-family="Arial,Helvetica" font-size="11" fill="#8b8b9e" text-anchor="middle">Profile</text>
    </svg>
  `;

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
