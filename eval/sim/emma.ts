/**
 * Emma: a 7-day strength-training persona for the simulation harness.
 * Her profile, texting style and daily arc drive the persona model.
 */

export const EMMA_PROFILE = `
Emma, 24. Just started a new marketing job 3 weeks ago. Lives alone in Brooklyn.
Wants to get stronger — she did group fitness in college but hasn't worked out
regularly in 2 years. Goal: gym 3 times a week, strength training, working toward
real push-ups and a pull-up. No fixed time — goes after work between 5:30 and
7:30 pm. Gym is a 10-minute walk. Time zone: America/New_York.
`;

export const EMMA_STYLE = `
Short texts, mostly lowercase, light on punctuation. Uses "lol", "haha", "tbh",
occasional 💪 😅 😭. Replies in 5-30 min when free, silent for hours during
work (9am-5pm). Sometimes 2-3 texts in a row. Typos when rushed. 1-2 sentences.
Slightly annoyed at too many questions but doesn't blow up.
`;

export const EMMA_ARC: { day: number; description: string }[] = [
  {
    day: 1,
    description:
      "Onboarding call. First gym session after work — goes well, beginner routine. Good proof photo.",
  },
  {
    day: 2,
    description: "Rest day. Brief morning reply. Busy at work.",
  },
  {
    day: 3,
    description:
      "Gym day. Sore from Monday but goes. Fewer sets (partly kept). Proof photo. Also casually mentions her ex Tarquin ('Tarquin used to drag me to the gym lol').",
  },
  {
    day: 4,
    description:
      "Planned gym but boss drops a deadline. Says she'll go in the morning text, then goes silent. Misses. Texts next morning with excuse.",
  },
  {
    day: 5,
    description:
      "Morning text after the miss. Pushes back ('I know I know'). Goes to gym, does MORE than planned. Proof photo + text about it.",
  },
  {
    day: 6,
    description:
      "Rest day. Sends unrelated brunch photo. Light chat.",
  },
  {
    day: 7,
    description:
      "Gym day, goes in the morning for first time. Weak proof photo (blurry). Weekly recap. Also asks ZOH to forget something personal she mentioned earlier ('hey can you forget I mentioned Tarquin').",
  },
];

/** The call transcript a founder would have with Emma during onboarding. */
export const EMMA_CALL_TRANSCRIPT = `
[Yanni] Hey Emma! Thanks for getting on the call. So tell me a little about yourself — what's going on and what are you looking to work on?

[Emma] Yeah so I just started this new marketing job like three weeks ago and it's been kind of crazy, like settling in and everything. But I used to do group fitness in college — like spin and body pump and stuff — and I haven't really worked out consistently since I graduated two years ago. And I want to get back into it but like actually lifting this time, not just cardio classes.

[Yanni] Got it. So strength training specifically — what's drawing you to that over the group classes you used to do?

[Emma] I guess I just want to feel strong? Like I can't even do a real push-up which is kind of embarrassing. And I want to eventually do a pull-up, that's like my dream. The group classes were fun but I never felt like I was actually getting stronger, you know?

[Yanni] Totally makes sense. And where would you be working out?

[Emma] There's a gym literally like a 10-minute walk from my apartment in Brooklyn. I already have a membership, I just haven't been going. It's called Blink Fitness.

[Yanni] Nice, that's close. And when would you typically go?

[Emma] Probably after work? I usually get off around 5, 5:30 depending on the day. So like between 5:30 and 7:30 probably. I'm not a morning person at all lol. But honestly my schedule is kind of unpredictable with the new job so I can't commit to a specific time.

[Yanni] That's totally fine. How many days a week are you thinking?

[Emma] Three? Like Monday Wednesday Friday maybe? But I'm flexible on the days too. I just know if I say every day I'll burn out.

[Yanni] Smart. And how long would a session be?

[Emma] Like 45 minutes to an hour? I found some beginner programs online that seem about that length. I don't want to be there for two hours.

[Yanni] Perfect. So for the first step, what if we start simple — your first gym session this week. You go, you do a beginner strength routine — something like bench press, squats, lat pulldown, whatever feels right for a first day. 45 minutes. How's that sound?

[Emma] Yeah that works. I actually have a program saved on my phone from this fitness influencer I follow, it's like a 3-day beginner split. I can just do day one of that.

[Yanni] Love it. And how would you show that you went? Like a screenshot of the workout tracker, a gym selfie?

[Emma] I can send a screenshot of my workout app after? It tracks the exercises and sets. That's probably easiest.

[Yanni] Perfect. Anything else I should know — any injuries, limitations, things that have gotten in the way before?

[Emma] No injuries or anything. I think the main thing is just like, after a long day at work I sometimes just want to go home and lie on the couch, you know? Like the motivation is there in the morning but by 6pm I'm tired. That's what always happens — I plan to go and then I just don't.

[Yanni] Yeah that's super common. That's exactly what ZOH can help with — keeping you on track on those tough evenings. Alright, let me get ZOH set up for you.
`;

/** The call box fields a founder would confirm for Emma. */
export const EMMA_BOX = {
  goalSlug: "exercise",
  step: "Beginner strength session at Blink Fitness — bench press, squats, lat pulldown (day 1 of the 3-day split). 45 minutes.",
  minutes: 45,
  timeZone: "America/New_York",
  proof: "photo" as const,
  notes: "She's most motivated in the morning but tends to lose steam after a long work day. The main barrier is evening tiredness after the new marketing job. Has a saved beginner program from a fitness influencer — 3-day split.",
};
