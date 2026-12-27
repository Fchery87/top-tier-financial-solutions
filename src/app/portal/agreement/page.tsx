'use client';

import * as React from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/Card';
import { Button } from '@/components/ui/Button';
import { 
  Loader2, FileSignature, CheckCircle, AlertTriangle, 
  ArrowLeft, Clock, Shield, XCircle
} from 'lucide-react';
import { motion } from 'framer-motion';
import { GradientOrbs, AnimatedGrid, NoiseOverlay } from '@/components/ui/AnimatedBackground';
import { sanitizeHtml } from '@/lib/safe-html';
import { AGREEMENT_INITIAL_FIELDS } from '@/lib/service-agreement-template';
import { isTypedSignatureValid } from '@/lib/typed-signature';

interface DisclosureItem {
  id: string;
  disclosure_type: string;
  disclosure_text: string;
  acknowledged: boolean;
}

interface Agreement {
  id: string;
  status: string;
  content: string | null;
  content_unreadable?: boolean;
  sent_at: string;
  expires_at: string | null;
  signed_at: string | null;
  cancellation_deadline: string | null;
  cancellation_deadline_label?: string | null;
  cancelled_at?: string | null;
  cancellation_window?: 'open' | 'closed' | 'not_applicable';
  disclosures: DisclosureItem[];
}

interface OpenCancellation {
  id: string;
  cancellation_deadline: string;
  cancellation_deadline_label: string;
}

interface InitialFields {
  [key: string]: string;
}

export default function AgreementPage() {
  const router = useRouter();
  const [agreement, setAgreement] = React.useState<Agreement | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [signing, setSigning] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [success, setSuccess] = React.useState(false);
  
  // Form state
  const [initials, setInitials] = React.useState<InitialFields>({});
  const [acknowledgedDisclosures, setAcknowledgedDisclosures] = React.useState<Set<string>>(new Set());
  const [signatureType, setSignatureType] = React.useState<'typed' | 'drawn'>('typed');
  const [typedSignature, setTypedSignature] = React.useState('');
  const [agreedToTerms, setAgreedToTerms] = React.useState(false);
  
  // Canvas ref for drawn signature
  const canvasRef = React.useRef<HTMLCanvasElement>(null);
  const [isDrawing, setIsDrawing] = React.useState(false);
  const [hasDrawnSignature, setHasDrawnSignature] = React.useState(false);

  // "Apply my initials": the client types their initials once and applies them; each section still shows them.
  const [myInitials, setMyInitials] = React.useState('');

  // Cancellation (CROA Cancellation Window).
  const [confirmingCancel, setConfirmingCancel] = React.useState(false);
  const [cancelling, setCancelling] = React.useState(false);
  const [cancelError, setCancelError] = React.useState<string | null>(null);
  // A signed agreement still inside its window, even when a newer agreement is pending.
  const [openCancellation, setOpenCancellation] = React.useState<OpenCancellation | null>(null);


  const fetchAgreement = async () => {
    setLoading(true);
    setError(null);
    try {
      const response = await fetch('/api/portal/agreement');
      if (response.ok) {
        const data = await response.json();
        if (data.agreement) {
          setAgreement(data.agreement);
          setOpenCancellation(data.open_cancellation ?? null);
          // Pre-populate acknowledged disclosures
          const acknowledged = new Set<string>();
          data.agreement.disclosures?.forEach((d: DisclosureItem) => {
            if (d.acknowledged) acknowledged.add(d.id);
          });
          setAcknowledgedDisclosures(acknowledged);
        }
      } else {
        const errData = await response.json();
        setError(errData.error || 'Failed to load agreement');
      }
    } catch (err) {
      console.error('Error fetching agreement:', err);
      setError('Failed to load agreement');
    } finally {
      setLoading(false);
    }
  };

  React.useEffect(() => {
    void fetchAgreement();
  }, []);

  // Canvas drawing handlers
  const startDrawing = (e: React.MouseEvent<HTMLCanvasElement> | React.TouchEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    
    setIsDrawing(true);
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    
    const rect = canvas.getBoundingClientRect();
    const x = 'touches' in e ? e.touches[0].clientX - rect.left : e.clientX - rect.left;
    const y = 'touches' in e ? e.touches[0].clientY - rect.top : e.clientY - rect.top;
    
    ctx.beginPath();
    ctx.moveTo(x, y);
  };

  const draw = (e: React.MouseEvent<HTMLCanvasElement> | React.TouchEvent<HTMLCanvasElement>) => {
    if (!isDrawing) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    
    const rect = canvas.getBoundingClientRect();
    const x = 'touches' in e ? e.touches[0].clientX - rect.left : e.clientX - rect.left;
    const y = 'touches' in e ? e.touches[0].clientY - rect.top : e.clientY - rect.top;
    
    ctx.lineTo(x, y);
    ctx.stroke();
    setHasDrawnSignature(true);
  };

  const stopDrawing = () => {
    setIsDrawing(false);
  };

  const clearSignature = () => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    setHasDrawnSignature(false);
  };

  React.useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    
    ctx.strokeStyle = '#0F172A';
    ctx.lineWidth = 2;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
  }, [signatureType]);

  const handleInitialChange = (field: string, value: string) => {
    setInitials(prev => ({ ...prev, [field]: value.replace(/[^A-Za-z]/g, '').toUpperCase().slice(0, 6) }));
  };

  const applyMyInitials = () => {
    const value = myInitials.replace(/[^A-Za-z]/g, '').toUpperCase().slice(0, 6);
    if (value.length < 2) return;
    setInitials(Object.fromEntries(initialFields.map((field) => [field, value])));
  };

  // True when the displayed agreement is itself the one inside its window; otherwise the open one (if any) is an
  // earlier signed agreement and the card targets it, whatever state the displayed agreement is in.
  const displayedIsOpen = agreement?.status === 'signed' && agreement.cancellation_window === 'open';

  const handleCancel = async () => {
    const targetId = displayedIsOpen ? agreement?.id : openCancellation?.id;
    if (!targetId) return;
    setCancelling(true);
    setCancelError(null);
    try {
      const response = await fetch('/api/portal/agreement/cancel', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agreement_id: targetId }),
      });
      if (!response.ok) {
        const body = await response.json().catch(() => ({}));
        setCancelError(typeof body.error === 'string' ? body.error : 'We could not cancel your agreement. Please try again or message our team.');
        return;
      }
      setConfirmingCancel(false);
      await fetchAgreement();
    } catch {
      setCancelError('We could not cancel your agreement. Please check your connection and try again.');
    } finally {
      setCancelling(false);
    }
  };

  const cancelCard = (
    <Card className="bg-card/80 border-border/50">
      <CardContent className="p-6 space-y-3">
        <h2 className="font-semibold text-foreground">Your right to cancel</h2>
        <p className="text-sm text-muted-foreground">
          Under the Credit Repair Organizations Act you may cancel this agreement without any charge within 3 business days of signing.
          Cancelling stops all work on your file and closes your engagement.
        </p>
        {!displayedIsOpen && openCancellation && (
          <p className="text-sm text-warning">
            Your earlier signed agreement can be cancelled without charge until {openCancellation.cancellation_deadline_label}.
          </p>
        )}
        {cancelError && (
          <p role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">{cancelError}</p>
        )}
        {confirmingCancel ? (
          <div className="flex flex-col gap-2 sm:flex-row">
            <Button variant="destructive" onClick={handleCancel} disabled={cancelling}>
              {cancelling && <Loader2 className="w-4 h-4 mr-2 animate-spin" aria-hidden="true" />}
              Yes, cancel my agreement
            </Button>
            <Button variant="outline" onClick={() => setConfirmingCancel(false)} disabled={cancelling}>
              Keep my agreement
            </Button>
          </div>
        ) : (
          <Button variant="outline" onClick={() => { setConfirmingCancel(true); setCancelError(null); }}>
            Cancel Agreement
          </Button>
        )}
      </CardContent>
    </Card>
  );

  const toggleDisclosure = (id: string) => {
    setAcknowledgedDisclosures(prev => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  };

  const initialFields: readonly string[] = AGREEMENT_INITIAL_FIELDS;

  const allInitialsComplete = initialFields.every(field => initials[field]?.length >= 2);
  const allDisclosuresAcknowledged = agreement?.disclosures?.every(d => acknowledgedDisclosures.has(d.id));
  const hasValidSignature = signatureType === 'typed' ? isTypedSignatureValid(typedSignature) : hasDrawnSignature;
  const isAgreementUnreadable = agreement?.content_unreadable === true || agreement?.content === null;
  const canSign = !isAgreementUnreadable && allInitialsComplete && allDisclosuresAcknowledged && hasValidSignature && agreedToTerms;

  const handleSign = async () => {
    if (!agreement || !canSign) return;
    
    setSigning(true);
    setError(null);
    
    try {
      let signatureData = typedSignature;
      
      if (signatureType === 'drawn' && canvasRef.current) {
        signatureData = canvasRef.current.toDataURL('image/png');
      }

      const response = await fetch('/api/portal/agreement/sign', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          agreementId: agreement.id,
          signatureData,
          signatureType,
          initials,
          disclosureAcknowledgments: agreement.disclosures?.map(d => ({
            id: d.id,
            acknowledged: acknowledgedDisclosures.has(d.id),
          })),
        }),
      });

      if (response.ok) {
        setSuccess(true);
        setTimeout(() => {
          router.push('/portal');
        }, 3000);
      } else {
        const errData = await response.json();
        setError(errData.error || 'Failed to sign agreement');
      }
    } catch (err) {
      console.error('Error signing agreement:', err);
      setError('Failed to sign agreement');
    } finally {
      setSigning(false);
    }
  };

  const renderAgreementContent = () => {
    if (!agreement || agreement.content === null || agreement.content_unreadable) return null;
    
    let content = agreement.content;
    
    // Replace initial placeholders with input fields or values
    initialFields.forEach(field => {
      const placeholder = `{{${field}}}`;
      const value = initials[field] || '';
      const initialHtml = `<span class="initial-value" style="display: inline-block; min-width: 50px; padding: 2px 8px; background: ${value ? '#D1FAE5' : '#F1F5F9'}; border: 1px solid ${value ? '#059669' : '#94A3B8'}; border-radius: 3px; font-weight: bold; text-align: center;">${value || '___'}</span>`;
      content = content.replaceAll(placeholder, () => initialHtml);
    });

    // Replace signing-time placeholders in every location they appear while pending
    if (agreement.status === 'signed' && agreement.signed_at) {
      content = content.replaceAll(
        '{{client_signature}}',
        () => `<em style="font-family: 'Brush Script MT', cursive; font-size: 24px;">Signed Electronically</em>`
      );
    } else {
      content = content.replaceAll('{{client_signature}}', () => '<em style="color: #999;">Sign below</em>');
      content = content.replaceAll('{{signature_date}}', () => '<em style="color: #999;">Set when you sign</em>');
      content = content.replaceAll('{{cancellation_deadline}}', () => '<em style="color: #999;">Set when you sign</em>');
    }

    return content;
  };

  if (success) {
    return (
      <div className="min-h-screen flex flex-col items-center justify-center p-8">
        <motion.div
          initial={{ scale: 0.8, opacity: 0 }}
          animate={{ scale: 1, opacity: 1 }}
          className="text-center"
        >
          <div className="w-20 h-20 rounded-full bg-success/15 flex items-center justify-center mx-auto mb-6">
            <CheckCircle className="w-10 h-10 text-success" />
          </div>
          <h1 className="font-display text-3xl font-light mb-4">Agreement Signed Successfully!</h1>
          <p className="text-muted-foreground mb-2">Thank you for signing your service agreement.</p>
          <p className="text-sm text-muted-foreground mb-6">
            You have 3 business days to cancel if you change your mind.
          </p>
          <p className="text-sm text-muted-foreground">Redirecting to your portal...</p>
        </motion.div>
      </div>
    );
  }

  return (
    <div className="portal-shell flex flex-col min-h-screen">
      {/* Hero Section */}
      <section className="relative pt-32 pb-8 md:pt-40 md:pb-12 overflow-hidden">
        <GradientOrbs className="opacity-50" />
        <AnimatedGrid className="opacity-20" />
        <NoiseOverlay opacity={0.02} />
        <div className="absolute inset-0 bg-gradient-to-b from-background/70 via-background/50 to-background z-[1]" />

        <div className="container relative z-10 mx-auto px-4 md:px-6">
          <motion.div
            initial={{ opacity: 0, y: 20 }}
            animate={{ opacity: 1, y: 0 }}
          >
            <Button asChild variant="ghost" className="mb-4">
              <Link href="/portal">
                <ArrowLeft className="w-4 h-4 mr-2" />
                Back to Portal
              </Link>
            </Button>
            <div className="flex items-center gap-3 mb-4">
              <div className="relative inline-flex">
                <div className="absolute -inset-1 bg-secondary/20 rounded-full blur-md" />
                <div className="relative inline-flex items-center gap-2 px-4 py-2 rounded-full bg-background/80 backdrop-blur-sm border border-secondary/30">
                  <FileSignature className="w-4 h-4 text-secondary" />
                  Service Agreement
                </div>
              </div>
            </div>
            <h1 className="font-display text-4xl md:text-5xl font-light tracking-tight mb-2">
              Credit Services Agreement
            </h1>
            <p className="text-muted-foreground">
              Please review and sign your service agreement below.
            </p>
          </motion.div>
        </div>
      </section>

      {/* Main Content */}
      <section className="py-8 bg-background relative flex-1">
        <div className="container mx-auto px-4 md:px-6">
          {!loading && !displayedIsOpen && openCancellation && (
            <div className="mb-6">{cancelCard}</div>
          )}
          {loading ? (
            <div className="flex items-center justify-center py-20">
              <Loader2 className="w-8 h-8 animate-spin text-secondary" />
            </div>
          ) : !agreement ? (
            <Card className="bg-card/80 backdrop-blur-sm border-border/50 p-8 text-center">
              <FileSignature className="w-12 h-12 text-secondary mx-auto mb-4" />
              <h2 className="font-display text-2xl font-light mb-2">No Agreement Available</h2>
              <p className="text-muted-foreground mb-4">
                {error || "You don't have a pending service agreement yet. Please contact us to get started with your credit repair journey."}
              </p>
              <div className="flex gap-3 justify-center">
                <Button asChild variant="outline">
                  <Link href="/portal">Return to Portal</Link>
                </Button>
                <Button asChild>
                  <Link href="/contact">Contact Us</Link>
                </Button>
              </div>
            </Card>
          ) : agreement.content_unreadable || agreement.content === null ? (
            <div className="space-y-6">
              <Card className="bg-destructive/10 border-destructive/30">
                <CardContent className="p-6 flex items-start gap-4">
                  <AlertTriangle className="w-8 h-8 text-destructive flex-shrink-0" aria-hidden="true" />
                  <div>
                    <h2 className="font-semibold text-destructive">Agreement unavailable</h2>
                    <p className="text-sm text-muted-foreground">
                      This agreement could not be read. Please contact our team for a new copy.
                    </p>
                  </div>
                </CardContent>
              </Card>
              {/* The right to cancel does not depend on being able to show the text. */}
              {displayedIsOpen && cancelCard}
            </div>
          ) : agreement.status === 'cancelled' ? (
            <Card className="bg-card/80 border-border/50">
              <CardContent className="p-6 flex items-start gap-4">
                <XCircle className="w-8 h-8 text-muted-foreground flex-shrink-0" aria-hidden="true" />
                <div>
                  <h2 className="font-semibold text-foreground">Agreement cancelled</h2>
                  <p className="text-sm text-muted-foreground">
                    You cancelled this agreement{agreement.cancelled_at ? ` on ${new Date(agreement.cancelled_at).toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' })}` : ''}.
                    Your engagement is closed and no fees will be charged. Message our team if you have questions.
                  </p>
                </div>
              </CardContent>
            </Card>
          ) : agreement?.status === 'signed' ? (
            <div className="space-y-6">
              <Card className="bg-success/10 border-success/30">
                <CardContent className="p-6 flex items-center gap-4">
                  <CheckCircle className="w-8 h-8 text-success flex-shrink-0" />
                  <div>
                    <h3 className="font-semibold text-success">Agreement Signed</h3>
                    <p className="text-sm text-muted-foreground">
                      Signed on {new Date(agreement.signed_at!).toLocaleDateString('en-US', {
                        weekday: 'long',
                        year: 'numeric',
                        month: 'long',
                        day: 'numeric',
                      })}
                    </p>
                    {agreement.cancellation_window === 'open' && agreement.cancellation_deadline && (
                      <p className="text-sm text-warning mt-1">
                        <Clock className="w-3 h-3 inline mr-1" aria-hidden="true" />
                        You may cancel without charge until {agreement.cancellation_deadline_label ?? new Date(agreement.cancellation_deadline).toLocaleString('en-US', { dateStyle: 'long', timeStyle: 'short' })}.
                      </p>
                    )}
                  </div>
                </CardContent>
              </Card>

              {displayedIsOpen && cancelCard}
              
              <Card className="bg-card/80 backdrop-blur-sm border-border/50">
                <CardContent className="p-6">
                  <div 
                    className="prose prose-sm max-w-none dark:prose-invert"
                    dangerouslySetInnerHTML={{ __html: sanitizeHtml(agreement.content) }}
                  />
                </CardContent>
              </Card>
            </div>
          ) : (
            <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
              {/* Agreement Content */}
              <div className="lg:col-span-2 space-y-6">
                {agreement?.expires_at && new Date(agreement.expires_at) < new Date() ? (
                  <Card className="bg-destructive/10 border-destructive/30">
                    <CardContent className="p-4 flex items-center gap-3">
                      <AlertTriangle className="w-5 h-5 text-destructive" />
                      <p className="text-sm text-destructive">
                        This agreement has expired. Please contact us for a new agreement.
                      </p>
                    </CardContent>
                  </Card>
                ) : (
                  <Card className="bg-warning/10 border-warning/30">
                    <CardContent className="p-4 flex items-center gap-3">
                      <Clock className="w-5 h-5 text-warning" />
                      <p className="text-sm text-warning">
                        Please review and sign by {agreement?.expires_at ? new Date(agreement.expires_at).toLocaleDateString() : 'the deadline'}.
                      </p>
                    </CardContent>
                  </Card>
                )}

                <Card className="bg-white dark:bg-card border-border">
                  <CardContent className="p-6 md:p-8">
                    <div 
                      className="prose prose-sm max-w-none"
                      style={{ color: '#000' }}
                      dangerouslySetInnerHTML={{ __html: sanitizeHtml(renderAgreementContent() || '') }}
                    />
                  </CardContent>
                </Card>
              </div>

              {/* Signing Panel */}
              <div className="space-y-4">
                <div className="sticky top-24">
                  {/* Initials Section */}
                  <Card className="bg-card/80 backdrop-blur-sm border-border/50 mb-4">
                    <CardHeader className="pb-3">
                      <CardTitle className="font-display text-lg flex items-center gap-2">
                        <Shield className="w-5 h-5 text-secondary" />
                        Initial Each Section
                      </CardTitle>
                      <CardDescription>
                        Enter your initials (2-3 letters) for each acknowledgment
                      </CardDescription>
                    </CardHeader>
                    <CardContent className="space-y-3">
                      <div className="rounded-lg border border-border/60 bg-muted/20 p-3 space-y-2">
                        <label htmlFor="my-initials" className="text-sm font-medium">Your initials</label>
                        <div className="flex gap-2">
                          <input
                            id="my-initials"
                            type="text"
                            value={myInitials}
                            onChange={(e) => setMyInitials(e.target.value.replace(/[^A-Za-z]/g, '').toUpperCase().slice(0, 6))}
                            className="w-20 px-2 py-1 text-center text-sm font-bold uppercase border rounded bg-background"
                            placeholder="AB"
                            maxLength={6}
                            autoComplete="off"
                          />
                          <Button type="button" variant="outline" size="sm" onClick={applyMyInitials} disabled={myInitials.length < 2}>
                            Apply my initials
                          </Button>
                        </div>
                        <p className="text-xs text-muted-foreground">Fills each section below. Read every section in the agreement before you sign.</p>
                      </div>
                      <div className="space-y-3 max-h-[300px] overflow-y-auto">
                      {initialFields.map((field, idx) => (
                        <div key={field} className="flex items-center gap-3">
                          <span className="text-xs text-muted-foreground w-6">{String.fromCharCode(65 + idx)}.</span>
                          <input
                            type="text"
                            value={initials[field] || ''}
                            onChange={(e) => handleInitialChange(field, e.target.value)}
                            aria-label={`Initials for section ${String.fromCharCode(65 + idx)}`}
                            className="w-16 px-2 py-1 text-center text-sm font-bold uppercase border rounded bg-background"
                            placeholder="___"
                            maxLength={6}
                          />
                          <span className={`text-xs ${initials[field]?.length >= 2 ? 'text-success' : 'text-muted-foreground'}`}>
                            {initials[field]?.length >= 2 ? <CheckCircle className="w-4 h-4" aria-label="Initialed" /> : 'Required'}
                          </span>
                        </div>
                      ))}
                      </div>
                    </CardContent>
                  </Card>

                  {/* Disclosures Section */}
                  <Card className="bg-card/80 backdrop-blur-sm border-border/50 mb-4">
                    <CardHeader className="pb-3">
                      <CardTitle className="font-display text-lg">Required Disclosures</CardTitle>
                      <CardDescription>
                        Read each disclosure and tick it yourself to acknowledge it
                      </CardDescription>
                    </CardHeader>
                    <CardContent className="space-y-3">
                      {agreement?.disclosures?.map((disclosure) => (
                        <label 
                          key={disclosure.id}
                          className={`flex items-start gap-3 p-3 rounded-lg border cursor-pointer transition-colors ${
                            acknowledgedDisclosures.has(disclosure.id)
                              ? 'bg-success/10 border-success/30'
                              : 'bg-muted/30 border-border hover:bg-muted/50'
                          }`}
                        >
                          <input
                            type="checkbox"
                            checked={acknowledgedDisclosures.has(disclosure.id)}
                            onChange={() => toggleDisclosure(disclosure.id)}
                            className="mt-1"
                          />
                          <span className="text-sm leading-relaxed">{disclosure.disclosure_text}</span>
                        </label>
                      ))}
                    </CardContent>
                  </Card>

                  {/* Signature Section */}
                  <Card className="bg-card/80 backdrop-blur-sm border-border/50 mb-4">
                    <CardHeader className="pb-3">
                      <CardTitle className="font-display text-lg flex items-center gap-2">
                        <FileSignature className="w-5 h-5 text-secondary" />
                        Your Signature
                      </CardTitle>
                    </CardHeader>
                    <CardContent className="space-y-4">
                      <div className="flex gap-2">
                        <Button
                          type="button"
                          variant={signatureType === 'typed' ? 'secondary' : 'outline'}
                          size="sm"
                          onClick={() => setSignatureType('typed')}
                          className="flex-1"
                        >
                          Type
                        </Button>
                        <Button
                          type="button"
                          variant={signatureType === 'drawn' ? 'secondary' : 'outline'}
                          size="sm"
                          onClick={() => setSignatureType('drawn')}
                          className="flex-1"
                        >
                          Draw
                        </Button>
                      </div>

                      {signatureType === 'typed' ? (
                        <div>
                          <input
                            type="text"
                            value={typedSignature}
                            onChange={(e) => setTypedSignature(e.target.value)}
                            placeholder="Type your full legal name"
                            className="w-full px-3 py-2 border rounded-lg bg-background text-lg"
                            style={{ fontFamily: "'Brush Script MT', cursive" }}
                          />
                          {typedSignature && (
                            <p className="mt-2 text-center text-2xl" style={{ fontFamily: "'Brush Script MT', cursive" }}>
                              {typedSignature}
                            </p>
                          )}
                        </div>
                      ) : (
                        <div>
                          <canvas
                            ref={canvasRef}
                            width={280}
                            height={100}
                            className="w-full border rounded-lg bg-white cursor-crosshair touch-none"
                            onMouseDown={startDrawing}
                            onMouseMove={draw}
                            onMouseUp={stopDrawing}
                            onMouseLeave={stopDrawing}
                            onTouchStart={startDrawing}
                            onTouchMove={draw}
                            onTouchEnd={stopDrawing}
                          />
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            onClick={clearSignature}
                            className="mt-2"
                          >
                            Clear
                          </Button>
                        </div>
                      )}
                    </CardContent>
                  </Card>

                  {/* Final Agreement */}
                  <Card className="bg-card/80 backdrop-blur-sm border-border/50">
                    <CardContent className="p-4 space-y-4">
                      <label className="flex items-start gap-3 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={agreedToTerms}
                          onChange={(e) => setAgreedToTerms(e.target.checked)}
                          className="mt-1"
                        />
                        <span className="text-sm">
                          I have read, understand, and agree to all terms and conditions of this Credit Services Agreement. I understand I have 3 business days to cancel.
                        </span>
                      </label>

                      {error && (
                        <div className="p-3 bg-destructive/10 border border-destructive/30 rounded-lg">
                          <p className="text-sm text-destructive">{error}</p>
                        </div>
                      )}

                      <Button
                        onClick={handleSign}
                        disabled={!canSign || signing}
                        className="w-full bg-secondary text-secondary-foreground hover:bg-secondary/90"
                        size="lg"
                      >
                        {signing ? (
                          <>
                            <Loader2 className="w-4 h-4 mr-2 animate-spin" />
                            Signing...
                          </>
                        ) : (
                          <>
                            <FileSignature className="w-4 h-4 mr-2" />
                            Sign Agreement
                          </>
                        )}
                      </Button>

                      {!canSign && (
                        <div className="text-xs text-muted-foreground space-y-1">
                          {!allInitialsComplete && <p>- Complete all initials</p>}
                          {!allDisclosuresAcknowledged && <p>- Acknowledge all disclosures</p>}
                          {!hasValidSignature && <p>- Provide your signature</p>}
                          {!agreedToTerms && <p>- Agree to terms</p>}
                        </div>
                      )}
                    </CardContent>
                  </Card>
                </div>
              </div>
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
