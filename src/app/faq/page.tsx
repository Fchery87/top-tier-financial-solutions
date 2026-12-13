import { Accordion } from '@/components/ui/Accordion';
import Link from 'next/link';
import { PageHeader } from '@/components/PageHeader';
import { ArrowUpRight } from 'lucide-react';

// Static copy: public pages never query the database (ADR 0010). Keep every answer
// factual and CROA-compliant — no promised results, timelines, or score changes.
const faqs = [
  {
    title: 'How long does the credit repair process take?',
    content:
      'Every credit report is different, so we cannot promise a timeline. Credit bureaus generally have 30 days to investigate a dispute (45 days in some cases), and many files need more than one dispute round. We explain the expected cadence for your file during your consultation.',
  },
  {
    title: 'Is credit repair legal?',
    content:
      'Yes. Under the Fair Credit Reporting Act (FCRA) you have the right to dispute information on your credit report that you believe is inaccurate, incomplete, or unverifiable. You can also dispute directly with the credit bureaus yourself at no cost. Credit repair organizations are regulated by the Credit Repair Organizations Act (CROA).',
  },
  {
    title: 'Can you guarantee a specific credit score increase?',
    content:
      'No. No one can lawfully guarantee a score increase or the removal of any specific item. Accurate, timely, and verifiable information can legally remain on your report. Outcomes depend on the credit bureaus and the companies that furnish your data.',
  },
  {
    title: 'What items can be disputed?',
    content:
      'Any item you believe is inaccurate, incomplete, or unverifiable can be disputed. This can include late payments, collections, charge-offs, public records, and inquiries. Before any dispute is sent, we review the item with you and only dispute claims you confirm are true.',
  },
  {
    title: 'When do I pay?',
    content:
      'We do not charge any fee before the services we agreed to are fully performed, as required by the Credit Repair Organizations Act. Your written agreement lists each fee, and you can cancel it without penalty within three business days of signing.',
  },
  {
    title: 'Will disputing items hurt my credit score?',
    content:
      'Filing a dispute does not by itself lower your credit score. Closing accounts or taking on new debt can affect a score, so we explain those trade-offs rather than recommend them by default.',
  },
];

export default function FAQPage() {
  return (
    <div className="flex flex-col">
      <PageHeader
        badge="Help Center"
        title="Questions,"
        titleHighlight="answered honestly."
        description="Straight answers about credit repair, your rights, and what to expect. If you don't see your question here, ask us directly."
      />

      {/* FAQ */}
      <section className="pb-20 md:pb-28">
        <div className="container mx-auto px-4 md:px-6">
          <div className="mx-auto max-w-3xl">
            <Accordion items={faqs} />
          </div>
        </div>
      </section>

      {/* CTA */}
      <section className="pb-20 md:pb-28">
        <div className="container mx-auto px-4 md:px-6">
          <div className="surface-ink relative overflow-hidden rounded-2xl px-7 py-14 text-center md:px-14 md:py-20">
            <div className="absolute inset-0 rule-grid-ink" aria-hidden />
            <div className="absolute inset-0 brass-glow" aria-hidden />
            <div className="relative mx-auto max-w-2xl">
              <h2 className="font-editorial text-4xl leading-[1.08] text-ink-foreground md:text-5xl">
                Still have <em>questions?</em>
              </h2>
              <p className="mt-5 leading-7 text-ink-muted">
                Our team is here to help. Reach out and get personalized answers about your situation.
              </p>
              <Link
                href="/contact"
                className="group/cta mt-9 inline-flex h-12 items-center justify-center gap-2 rounded-lg bg-ink-foreground px-7 text-[15px] font-medium text-ink shadow-[inset_0_1px_0_hsl(0_0%_100%/0.5),0_1px_3px_hsl(0_0%_0%/0.4)] transition-[background-color,transform] duration-[160ms] ease-[var(--ease-out)] hover:bg-white active:scale-[0.97]"
              >
                Contact Us
                <ArrowUpRight className="h-4 w-4 transition-transform duration-[160ms] ease-[var(--ease-out)] group-hover/cta:translate-x-0.5 group-hover/cta:-translate-y-0.5" />
              </Link>
            </div>
          </div>
        </div>
      </section>
    </div>
  );
}
