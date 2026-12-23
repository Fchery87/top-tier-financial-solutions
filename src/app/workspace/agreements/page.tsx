'use client';

import * as React from 'react';
import { motion } from 'framer-motion';
import { 
  Plus, 
  FileSignature, 
  Pencil, 
  Trash2, 
  Loader2,
  Check,
  X,
  Eye,
  Copy
} from 'lucide-react';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/Card';
import { Button } from '@/components/ui/Button';
import { DataTable } from '@/components/workspace/DataTable';
import { StatusBadge } from '@/components/workspace/StatusBadge';
import { AdminPageHeader } from '@/components/workspace/AdminPageHeader';
import { StatGrid } from '@/components/workspace/StatGrid';
import { DISCLOSURE_TEXTS, NY_SERVICE_AGREEMENT_TEMPLATE, REQUIRED_DISCLOSURES_NY, type DisclosureType } from '@/lib/service-agreement-template';
import { sanitizeHtml } from '@/lib/safe-html';
import { toast } from 'sonner';
import { ConfirmDialog } from '@/components/ui/ConfirmDialog';

interface AgreementTemplate {
  id: string;
  name: string;
  version: string;
  content: string;
  requiredDisclosures: string | null;
  cancellationPeriodDays: number;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

const DISCLOSURE_OPTIONS = [
  { value: 'right_to_cancel', label: 'Right to Cancel (CROA Required)' },
  { value: 'no_guarantee', label: 'No Guarantee Disclosure' },
  { value: 'credit_bureau_rights', label: 'Credit Bureau Rights' },
  { value: 'written_contract', label: 'Written Contract Notice' },
  { value: 'fee_disclosure', label: 'Fee Disclosure (No Advance Fees - NY Required)' },
  { value: 'ny_adverse_data', label: 'NY Time Limits on Adverse Data' },
  { value: 'information_statement', label: 'NY Information Statement (GBL 458-d)' },
] satisfies readonly { value: DisclosureType; label: string }[];

const isDisclosureType = (value: unknown): value is DisclosureType =>
  typeof value === 'string' && value in DISCLOSURE_TEXTS;

const parseStoredDisclosures = (value: string | null): DisclosureType[] | null => {
  if (!value) return [...REQUIRED_DISCLOSURES_NY];

  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed) || !parsed.every(isDisclosureType)) return null;
    return [...parsed];
  } catch {
    return null;
  }
};

type AgreementFormData = {
  name: string;
  version: string;
  content: string;
  requiredDisclosures: DisclosureType[];
  cancellationPeriodDays: number;
  isActive: boolean;
};

// Use the comprehensive NY GBL Article 28-BB compliant template as default
const DEFAULT_TEMPLATE = NY_SERVICE_AGREEMENT_TEMPLATE;

export default function AgreementsPage() {
  const [templates, setTemplates] = React.useState<AgreementTemplate[]>([]);
  const [loading, setLoading] = React.useState(true);
  const [isModalOpen, setIsModalOpen] = React.useState(false);
  const [isPreviewOpen, setIsPreviewOpen] = React.useState(false);
  const [editingTemplate, setEditingTemplate] = React.useState<AgreementTemplate | null>(null);
  const [previewContent, setPreviewContent] = React.useState('');
  const [saving, setSaving] = React.useState(false);
  const [pendingDeleteId, setPendingDeleteId] = React.useState<string | null>(null);

  const [formData, setFormData] = React.useState<AgreementFormData>({
    name: '',
    version: '1.0',
    content: DEFAULT_TEMPLATE,
    requiredDisclosures: [...REQUIRED_DISCLOSURES_NY],
    cancellationPeriodDays: 3,
    isActive: true,
  });

  const fetchTemplates = async () => {
    setLoading(true);
    try {
      const response = await fetch('/api/workspace/agreements?type=templates&limit=100');
      if (response.ok) {
        const data = await response.json();
        setTemplates(data.items);
      }
    } catch (error) {
      console.error('Error fetching templates:', error);
    } finally {
      setLoading(false);
    }
  };

  React.useEffect(() => {
    fetchTemplates();
  }, []);

  const openCreateModal = () => {
    setEditingTemplate(null);
    setFormData({
      name: '',
      version: '1.0',
      content: DEFAULT_TEMPLATE,
      requiredDisclosures: [...REQUIRED_DISCLOSURES_NY],
      cancellationPeriodDays: 3,
      isActive: true,
    });
    setIsModalOpen(true);
  };

  const openEditModal = (template: AgreementTemplate) => {
    const requiredDisclosures = parseStoredDisclosures(template.requiredDisclosures);
    if (!requiredDisclosures) {
      toast.error('This template has invalid disclosure selections and cannot be opened.');
      return;
    }

    setEditingTemplate(template);
    setFormData({
      name: template.name || '',
      version: template.version || '1.0',
      content: template.content || '',
      requiredDisclosures,
      cancellationPeriodDays: template.cancellationPeriodDays ?? 3,
      isActive: template.isActive ?? false,
    });
    setIsModalOpen(true);
  };

  const openPreview = (template: AgreementTemplate) => {
    let content = template.content;
    content = content.replace(/\{\{client_name\}\}/g, 'John Doe');
    content = content.replace(/\{\{client_email\}\}/g, 'john.doe@example.com');
    content = content.replace(/\{\{client_phone\}\}/g, '(555) 123-4567');
    content = content.replace(/\{\{date\}\}/g, new Date().toLocaleDateString());
    content = content.replace(/\{\{company_name\}\}/g, 'Top Tier Financial Solutions');
    setPreviewContent(content);
    setIsPreviewOpen(true);
  };

  const handleSave = async () => {
    if (!formData.name || !formData.content) {
      toast.error('Name and content are required');
      return;
    }

    setSaving(true);
    try {
      const url = editingTemplate 
        ? `/api/workspace/agreements/${editingTemplate.id}`
        : '/api/workspace/agreements';
      
      const response = await fetch(url, {
        method: editingTemplate ? 'PUT' : 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          type: 'template',
          name: formData.name,
          version: formData.version,
          content: formData.content,
          requiredDisclosures: formData.requiredDisclosures,
          cancellationPeriodDays: formData.cancellationPeriodDays,
          isActive: formData.isActive,
        }),
      });

      if (response.ok) {
        setIsModalOpen(false);
        fetchTemplates();
      } else {
        const error = await response.json();
        toast.error(error.error || 'Failed to save template');
      }
    } catch (error) {
      console.error('Error saving template:', error);
      toast.error('Failed to save template');
    } finally {
      setSaving(false);
    }
  };

  const handleToggleActive = async (template: AgreementTemplate) => {
    try {
      const response = await fetch(`/api/workspace/agreements/${template.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'template', isActive: !template.isActive }),
      });

      if (response.ok) {
        fetchTemplates();
      }
    } catch (error) {
      console.error('Error toggling active status:', error);
    }
  };

  const handleDelete = (id: string) => {
    setPendingDeleteId(id);
  };

  const confirmDelete = async () => {
    if (!pendingDeleteId) return;
    try {
      const response = await fetch(`/api/workspace/agreements/${pendingDeleteId}`, { method: 'DELETE' });
      if (response.ok) {
        fetchTemplates();
      }
    } catch (error) {
      console.error('Error deleting template:', error);
    } finally {
      setPendingDeleteId(null);
    }
  };

  const handleDuplicate = (template: AgreementTemplate) => {
    const requiredDisclosures = parseStoredDisclosures(template.requiredDisclosures);
    if (!requiredDisclosures) {
      toast.error('This template has invalid disclosure selections and cannot be duplicated.');
      return;
    }

    setEditingTemplate(null);
    setFormData({
      name: `${template.name || ''} (Copy)`,
      version: '1.0',
      content: template.content || '',
      requiredDisclosures,
      cancellationPeriodDays: template.cancellationPeriodDays ?? 3,
      isActive: true,
    });
    setIsModalOpen(true);
  };

  const toggleDisclosure = (value: DisclosureType) => {
    setFormData(prev => {
      const current = prev.requiredDisclosures || [];
      return {
        ...prev,
        requiredDisclosures: current.includes(value)
          ? current.filter(d => d !== value)
          : [...current, value],
      };
    });
  };

  const columns = [
    {
      key: 'name',
      header: 'Template Name',
      render: (item: AgreementTemplate) => (
        <div className="flex items-center gap-3">
          <div className="p-2 rounded-lg bg-secondary/10">
            <FileSignature className="w-4 h-4 text-secondary" />
          </div>
          <div>
            <p className="font-medium">{item.name}</p>
            <p className="text-xs text-muted-foreground">Version {item.version}</p>
          </div>
        </div>
      ),
    },
    {
      key: 'disclosures',
      header: 'Required Disclosures',
      render: (item: AgreementTemplate) => {
        const disclosures = item.requiredDisclosures 
          ? JSON.parse(item.requiredDisclosures) 
          : [];
        return (
          <span className="text-sm text-muted-foreground">
            {disclosures.length} disclosure(s)
          </span>
        );
      },
    },
    {
      key: 'cancellation',
      header: 'Cancel Period',
      render: (item: AgreementTemplate) => (
        <span className="text-sm">{item.cancellationPeriodDays} days</span>
      ),
    },
    {
      key: 'isActive',
      header: 'Status',
      render: (item: AgreementTemplate) => (
        <StatusBadge 
          status={item.isActive ? 'Active' : 'Inactive'} 
          variant={item.isActive ? 'success' : 'danger'}
        />
      ),
    },
    {
      key: 'actions',
      header: 'Actions',
      render: (item: AgreementTemplate) => (
        <div className="flex items-center gap-1">
          <Button 
            variant="ghost" 
            size="icon" 
            className="h-8 w-8"
            onClick={(e) => { e.stopPropagation(); openPreview(item); }}
            title="Preview"
          >
            <Eye className="w-4 h-4" />
          </Button>
          <Button 
            variant="ghost" 
            size="icon" 
            className="h-8 w-8"
            onClick={(e) => { e.stopPropagation(); openEditModal(item); }}
            title="Edit"
          >
            <Pencil className="w-4 h-4" />
          </Button>
          <Button 
            variant="ghost" 
            size="icon" 
            className="h-8 w-8"
            onClick={(e) => { e.stopPropagation(); handleDuplicate(item); }}
            title="Duplicate"
          >
            <Copy className="w-4 h-4" />
          </Button>
          <Button 
            variant="ghost" 
            size="icon" 
            className="h-8 w-8"
            onClick={(e) => { e.stopPropagation(); handleToggleActive(item); }}
            title={item.isActive ? 'Deactivate' : 'Activate'}
          >
            {item.isActive ? (
              <X className="w-4 h-4 text-destructive" />
            ) : (
              <Check className="w-4 h-4 text-success" />
            )}
          </Button>
          <Button 
            variant="ghost" 
            size="icon" 
            className="h-8 w-8 text-destructive hover:text-destructive"
            onClick={(e) => { e.stopPropagation(); handleDelete(item.id); }}
            title="Delete"
          >
            <Trash2 className="w-4 h-4" />
          </Button>
        </div>
      ),
    },
  ];

  const activeCount = templates.filter(t => t.isActive).length;

  return (
    <div className="space-y-6">
      <AdminPageHeader
        eyebrow="Case Management"
        title="Agreement Templates"
        description="CROA-compliant client agreement templates."
        actions={
          <Button onClick={openCreateModal}>
            <Plus className="mr-2 h-4 w-4" />
            Create Template
          </Button>
        }
      />

      <StatGrid
        items={[
          { label: 'Total Templates', value: templates.length, icon: FileSignature },
          { label: 'Active Templates', value: activeCount, tone: 'up', icon: Check },
        ]}
        columns={2}
      />

      {/* CROA Notice */}
      <Card className="border-secondary/20 bg-secondary/5">
        <CardContent className="p-4">
          <p className="text-sm text-muted-foreground">
            <strong className="text-secondary">CROA Compliance:</strong> All agreements include mandatory
            3-day right to cancel, required disclosures, and prohibition on advance fees.
            Templates should be reviewed by legal counsel.
          </p>
        </CardContent>
      </Card>

      {/* Data Table */}
      <DataTable
        columns={columns}
        data={templates}
        loading={loading}
        emptyMessage="No agreement templates found. Create your first template to get started."
      />

      {/* Create/Edit Modal */}
      {isModalOpen && (
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50 backdrop-blur-sm overflow-y-auto"
          onClick={() => setIsModalOpen(false)}
        >
          <motion.div
            initial={{ scale: 0.95, opacity: 0 }}
            animate={{ scale: 1, opacity: 1 }}
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-4xl my-8"
          >
            <Card className="bg-card border-border shadow-2xl max-h-[90vh] overflow-y-auto">
              <CardHeader>
                <CardTitle>{editingTemplate ? 'Edit Template' : 'Create Agreement Template'}</CardTitle>
                <CardDescription>
                  Create a CROA-compliant client agreement template
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-6">
                <div className="grid grid-cols-2 gap-4">
                  <div className="space-y-2">
                    <label className="text-sm font-medium">Template Name *</label>
                    <input
                      type="text"
                      value={formData.name || ''}
                      onChange={(e) => setFormData({ ...formData, name: e.target.value })}
                      className="w-full px-3 py-2 rounded-lg border border-border bg-background text-foreground focus:outline-none focus:ring-2 focus:ring-secondary"
                      placeholder="Standard Client Agreement"
                    />
                  </div>
                  <div className="space-y-2">
                    <label className="text-sm font-medium">Version</label>
                    <input
                      type="text"
                      value={formData.version || ''}
                      onChange={(e) => setFormData({ ...formData, version: e.target.value })}
                      className="w-full px-3 py-2 rounded-lg border border-border bg-background text-foreground focus:outline-none focus:ring-2 focus:ring-secondary"
                      placeholder="1.0"
                    />
                  </div>
                </div>

                <div className="space-y-2">
                  <label className="text-sm font-medium">Cancellation Period (Days)</label>
                  <input
                    type="number"
                    min="3"
                    value={formData.cancellationPeriodDays ?? 3}
                    onChange={(e) => setFormData({ ...formData, cancellationPeriodDays: parseInt(e.target.value) || 3 })}
                    className="w-32 px-3 py-2 rounded-lg border border-border bg-background text-foreground focus:outline-none focus:ring-2 focus:ring-secondary"
                  />
                  <p className="text-xs text-muted-foreground">CROA requires minimum 3 business days</p>
                </div>

                <div className="space-y-2">
                  <label className="text-sm font-medium">Required Disclosures</label>
                  <div className="grid grid-cols-2 gap-2">
                    {DISCLOSURE_OPTIONS.map((option) => (
                      <label key={option.value} className="flex items-center gap-2 p-2 rounded-lg border border-border hover:bg-muted/50 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={(formData.requiredDisclosures || []).includes(option.value)}
                          onChange={() => toggleDisclosure(option.value)}
                          className="w-4 h-4"
                        />
                        <span className="text-sm">{option.label}</span>
                      </label>
                    ))}
                  </div>
                </div>

                <div className="space-y-2">
                  <label className="text-sm font-medium">Agreement Content (HTML) *</label>
                  <p className="text-xs text-muted-foreground mb-2">
                    Available placeholders: {`{{client_name}}, {{client_email}}, {{client_phone}}, {{date}}, {{company_name}}`}
                  </p>
                  <textarea
                    value={formData.content || ''}
                    onChange={(e) => setFormData({ ...formData, content: e.target.value })}
                    className="w-full px-3 py-2 rounded-lg border border-border bg-background text-foreground focus:outline-none focus:ring-2 focus:ring-secondary min-h-[300px] font-mono text-sm"
                    placeholder="Enter HTML content..."
                  />
                </div>

                <div className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    id="is_active"
                    checked={formData.isActive ?? false}
                    onChange={(e) => setFormData({ ...formData, isActive: e.target.checked })}
                    className="w-4 h-4"
                  />
                  <label htmlFor="is_active" className="text-sm">Active (available for use)</label>
                </div>

                <div className="flex gap-2 pt-4">
                  <Button 
                    variant="outline" 
                    className="flex-1"
                    onClick={() => setIsModalOpen(false)}
                  >
                    Cancel
                  </Button>
                  <Button 
                    variant="outline"
                    onClick={() => {
                      let content = formData.content;
                      content = content.replace(/\{\{client_name\}\}/g, 'John Doe');
                      content = content.replace(/\{\{client_email\}\}/g, 'john.doe@example.com');
                      content = content.replace(/\{\{client_phone\}\}/g, '(555) 123-4567');
                      content = content.replace(/\{\{date\}\}/g, new Date().toLocaleDateString());
                      content = content.replace(/\{\{company_name\}\}/g, 'Top Tier Financial Solutions');
                      setPreviewContent(content);
                      setIsPreviewOpen(true);
                    }}
                  >
                    <Eye className="w-4 h-4 mr-2" />
                    Preview
                  </Button>
                  <Button 
                    className="flex-1"
                    onClick={handleSave}
                    disabled={saving || !formData.name || !formData.content}
                  >
                    {saving && <Loader2 className="w-4 h-4 mr-2 animate-spin" />}
                    {editingTemplate ? 'Update Template' : 'Create Template'}
                  </Button>
                </div>
              </CardContent>
            </Card>
          </motion.div>
        </motion.div>
      )}

      {/* Preview Modal */}
      {isPreviewOpen && (
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          className="fixed inset-0 z-[60] flex items-center justify-center p-4 bg-black/50 backdrop-blur-sm overflow-y-auto"
          onClick={() => setIsPreviewOpen(false)}
        >
          <motion.div
            initial={{ scale: 0.95, opacity: 0 }}
            animate={{ scale: 1, opacity: 1 }}
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-4xl my-8"
          >
            <Card className="bg-white border-border shadow-2xl max-h-[90vh] overflow-y-auto">
              <CardHeader className="flex flex-row items-center justify-between">
                <CardTitle>Agreement Preview</CardTitle>
                <Button variant="ghost" size="icon" onClick={() => setIsPreviewOpen(false)}>
                  <X className="w-4 h-4" />
                </Button>
              </CardHeader>
              <CardContent>
                <div 
                  className="prose max-w-none"
                  dangerouslySetInnerHTML={{ __html: sanitizeHtml(previewContent) }}
                />
              </CardContent>
            </Card>
          </motion.div>
        </motion.div>
      )}
      <ConfirmDialog
        open={pendingDeleteId !== null}
        onOpenChange={(open) => { if (!open) setPendingDeleteId(null); }}
        title="Delete Template"
        description="Are you sure you want to delete this template? This cannot be undone."
        confirmLabel="Delete"
        onConfirm={confirmDelete}
        variant="danger"
      />
    </div>
  );
}
