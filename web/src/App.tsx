import { Navigate, Route, Routes, useLocation } from 'react-router-dom';
import { useAuth } from './lib/auth';
import { Shell } from './components/layout';
import { Empty, Loading, PageHeader } from './components/ui';
import { LoginPage } from './pages/Login';
import { DashboardPage } from './pages/Dashboard';
import { CustomerDetailPage, CustomersPage, LeadDetailPage, LeadsPage, OpportunitiesPage, OpportunityDetailPage, TasksPage } from './pages/sales';
import { QuotationDetailPage, QuotationEditorPage, QuotationsPage } from './pages/quotations';
import { ApprovalDetailPage, ApprovalsPage } from './pages/approvals';
import { PartnerDetailPage, PartnersPage } from './pages/partners';
import { ProjectDetailPage, ProjectsPage } from './pages/projects';
import { InvoicesPage, PaymentDetailPage, PaymentsPage } from './pages/finance';
import { CommissionsPage } from './pages/commissions';
import { FieldHomePage, FieldProjectPage, FieldSyncPage } from './pages/field';
import { CustomerHomePage, CustomerProjectPage, CustomerQuotationPage, CustomerTicketPage, CustomerTicketsPage, PartnerCompliancePage, PartnerHomePage, PartnerProjectsPage, PartnerTeamPage } from './pages/portals';
import { AmcDetailPage, AssetDetailPage, AssetsPage, TicketDetailPage, TicketsPage } from './pages/maintenance';

function NotFound() {
  return <><PageHeader title="Page not found" /><Empty title="There is nothing at this address.">Check the link, or use the navigation on the left.</Empty></>;
}

function Home() {
  const { kind, can } = useAuth();
  if (kind === 'partner') return <Navigate to={can('partner_portal.access') ? '/partner' : '/field'} replace />;
  if (kind === 'customer') return <Navigate to="/portal" replace />;
  if (!can('dashboard.view')) return <Navigate to="/field" replace />;
  return <DashboardPage />;
}

export function App() {
  const { me, loading } = useAuth();
  const loc = useLocation();
  if (loading) return <div style={{ padding: 40 }}><Loading /></div>;
  if (!me || me.mfaPending) return <LoginPage key={loc.key} />;
  return (
    <Routes>
      <Route element={<Shell />}>
        <Route index element={<Home />} />
        <Route path="tasks" element={<TasksPage />} />
        <Route path="approvals" element={<ApprovalsPage />} />
        <Route path="approvals/:id" element={<ApprovalDetailPage />} />
        <Route path="leads" element={<LeadsPage />} />
        <Route path="leads/:id" element={<LeadDetailPage />} />
        <Route path="customers" element={<CustomersPage />} />
        <Route path="customers/:id" element={<CustomerDetailPage />} />
        <Route path="opportunities" element={<OpportunitiesPage />} />
        <Route path="opportunities/:id" element={<OpportunityDetailPage />} />
        <Route path="quotations" element={<QuotationsPage />} />
        <Route path="quotations/new" element={<QuotationEditorPage />} />
        <Route path="quotations/:id" element={<QuotationDetailPage />} />
        <Route path="quotations/:id/edit" element={<QuotationEditorPage />} />
        <Route path="partners" element={<PartnersPage />} />
        <Route path="partners/:id" element={<PartnerDetailPage />} />
        <Route path="projects" element={<ProjectsPage />} />
        <Route path="projects/:id" element={<ProjectDetailPage />} />
        <Route path="payments" element={<PaymentsPage />} />
        <Route path="payments/:id" element={<PaymentDetailPage />} />
        <Route path="invoices" element={<InvoicesPage />} />
        <Route path="commissions" element={<CommissionsPage />} />
        <Route path="assets" element={<AssetsPage />} />
        <Route path="assets/:id" element={<AssetDetailPage />} />
        <Route path="amc/:id" element={<AmcDetailPage />} />
        <Route path="tickets" element={<TicketsPage />} />
        <Route path="tickets/:id" element={<TicketDetailPage />} />
        <Route path="field" element={<FieldHomePage />} />
        <Route path="field/sync" element={<FieldSyncPage />} />
        <Route path="field/projects/:id" element={<FieldProjectPage />} />
        <Route path="partner" element={<PartnerHomePage />} />
        <Route path="partner/projects" element={<PartnerProjectsPage />} />
        <Route path="partner/projects/:id" element={<ProjectDetailPage base="/partner/projects" />} />
        <Route path="partner/tickets/:id" element={<TicketDetailPage base="/partner" />} />
        <Route path="partner/commissions" element={<CommissionsPage portal />} />
        <Route path="partner/compliance" element={<PartnerCompliancePage />} />
        <Route path="partner/team" element={<PartnerTeamPage />} />
        <Route path="portal" element={<CustomerHomePage />} />
        <Route path="portal/quotations/:id" element={<CustomerQuotationPage />} />
        <Route path="portal/projects/:id" element={<CustomerProjectPage />} />
        <Route path="portal/tickets" element={<CustomerTicketsPage />} />
        <Route path="portal/tickets/:id" element={<CustomerTicketPage />} />
        <Route path="*" element={<NotFound />} />
      </Route>
    </Routes>
  );
}
