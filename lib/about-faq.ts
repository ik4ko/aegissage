import { advisor } from './site';

/**
 * The About page's visible FAQ. Lives here, not in the page file, so the
 * page, its FAQPage schema and /llms-full.txt all read the same answers.
 */
export const ABOUT_FAQ: { question: string; answer: string }[] = [
  {
    question: 'How is your help paid for?',
    answer:
      'You do not pay me anything. If you enroll in a plan through me, the insurance company pays me a commission. Your premium is the same whether you enroll through me, through a call center or on your own.',
  },
  {
    question: 'Do I have to enroll in anything?',
    answer:
      'No. You can ask questions, compare options and decide to keep what you have. That is a perfectly good outcome, and it costs you nothing.',
  },
  {
    question: 'Do you offer every Medicare plan?',
    answer:
      'No. I work with some of the organizations that offer plans, not all of them, and the disclosure at the bottom of every page says how many. If a plan I do not offer looks like a better fit, I will tell you. You can always see every option at Medicare.gov or by calling 1-800-MEDICARE.',
  },
  {
    question: 'How do you check my doctors and prescriptions?',
    answer:
      'Before we look at any plan, we write down every doctor you see and every medication you take, with the dose. I check each doctor against each plan’s network and each medication against each plan’s drug list. Then we look at the plans side by side and talk through the trade-offs.',
  },
  {
    question: 'What areas do you serve?',
    answer: `I am licensed in ${advisor.licensedStates.length} states and can help anywhere I am licensed by phone or video. Most of the people I work with live in Bergen and Hudson counties in New Jersey, New York City and Philadelphia.`,
  },
  {
    question: 'Can we meet in person?',
    answer:
      'Yes, within about an hour of Edgewater, which includes Bergen and Hudson counties and New York City. I can come to your home, a library or wherever is easiest, and a family member is welcome. Farther than that, including Philadelphia, we talk by phone or video call. Before we discuss specific plans, Medicare requires me to ask you to agree to a short Scope of Appointment form.',
  },
  {
    question: 'Which languages do you speak?',
    answer:
      'English, Georgian and Russian. Georgian is my native language. If your children help you with Medicare, we can mix languages so everyone follows.',
  },
];
