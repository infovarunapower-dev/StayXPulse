import React, { useEffect } from 'react';
import { BrowserRouter, Routes, Route, Navigate, useNavigate } from 'react-router-dom';
import { Toaster } from 'react-hot-toast';
import toast from 'react-hot-toast';
import { AuthProvider, useAuth } from './context/AuthContext';
import ProtectedRoute, { Loader } from './components/common/ProtectedRoute';
import AppShell from './components/layout/AppShell';
import PushManager from './components/PushManager';
import VisitTracker from './components/VisitTracker';
import { Analytics as VercelAnalytics } from '@vercel/analytics/react';
import { App as CapacitorApp } from '@capacitor/app';
import { Capacitor } from '@capacitor/core';

import LoginPage          from './pages/auth/LoginPage';
import RegisterPage       from './pages/auth/RegisterPage';
import ForgotPasswordPage from './pages/auth/ForgotPasswordPage';
import ResetPasswordPage  from './pages/auth/ResetPasswordPage';

import SADashboard from './pages/superadmin/Dashboard';
import SAHotelList from './pages/superadmin/HotelList';
import { PaidHotels, PaymentHistory, ManagePlans, EmailReminders, OverallSummary } from './pages/superadmin/SuperAdminPages';
import EmailSettings from './pages/superadmin/EmailSettings';
import AndroidApp from './pages/superadmin/AndroidApp';
import ActivityLogs from './pages/superadmin/ActivityLogs';

import HotelDashboard  from './pages/hotel/HotelDashboard';
import QRManagement    from './pages/hotel/QRManagement';
import FoodManagement  from './pages/hotel/FoodManagement';
import ServiceManagement from './pages/hotel/ServiceManagement';
import { ServiceRequests, FoodOrders } from './pages/hotel/OrdersAndRequests';
import Analytics       from './pages/hotel/Analytics';
import UpgradePlan     from './pages/hotel/UpgradePlan';
import Subscription    from './pages/hotel/Subscription';
import HotelProfile    from './pages/hotel/HotelProfile';
import HMXIntegration  from './pages/hotel/HMXIntegration';
import GuestLanding    from './pages/guest/GuestLanding';

// Where a signed-in user belongs, by role.
const homeFor = (user) => (user?.role === 'superadmin' ? '/admin/dashboard' : '/hotel/dashboard');

// Public pages (login/register): if the session is already restored, never show
// the form — send the user straight to their dashboard. This is what keeps the
// native app from parking a logged-in user on /login after a cold restart.
const PublicOnlyRoute = ({ children }) => {
  const { user, loading } = useAuth();
  if (loading) return <Loader />;
  if (user) return <Navigate to={homeFor(user)} replace />;
  return children;
};

// Root/unknown routes: go to the dashboard if signed in, else to login — never
// unconditionally to /login (that discarded a valid restored session).
const HomeRedirect = () => {
  const { user, loading } = useAuth();
  if (loading) return <Loader />;
  return <Navigate to={user ? homeFor(user) : '/login'} replace />;
};

const SA = ({ children }) => (
  <ProtectedRoute allowedRoles={['superadmin']}>
    <AppShell>{children}</AppShell>
  </ProtectedRoute>
);
const HA = ({ children }) => (
  <ProtectedRoute allowedRoles={['hoteladmin']}>
    <AppShell>{children}</AppShell>
  </ProtectedRoute>
);

// Routes the hotel admin to the upgrade page when the backend reports the
// trial/subscription has ended (402 SUBSCRIPTION_REQUIRED via api.js).
const AccessGuard = () => {
  const navigate = useNavigate();
  useEffect(() => {
    const handler = () => {
      if (window.location.pathname !== '/hotel/upgrade') {
        toast('🔒 Your trial has ended — please choose a plan to continue', { id: 'sub-required', icon: '🔒' });
        navigate('/hotel/upgrade');
      }
    };
    window.addEventListener('sxp:subscription-required', handler);
    return () => window.removeEventListener('sxp:subscription-required', handler);
  }, [navigate]);
  return null;
};

// Sends the user back to login when the token expires mid-session (401 via
// api.js). Without this the dashboard stayed on screen with every request
// failing silently — stale data, a frozen order count and no new-order chime,
// with nothing on screen to explain why.
const AuthGuard = () => {
  const navigate = useNavigate();
  const { logout } = useAuth();
  useEffect(() => {
    const handler = () => {
      logout();
      toast('Your session has expired — please log in again', { id: 'session-expired', icon: '🔑' });
      navigate('/login');
    };
    window.addEventListener('sxp:unauthorized', handler);
    return () => window.removeEventListener('sxp:unauthorized', handler);
  }, [navigate, logout]);
  return null;
};

// Android hardware back button. Without this, Capacitor's default fires and the
// app EXITS on every back press. Instead: navigate back through the app, and
// only on a top-level "home" screen ask to exit (double-press, so a stray tap
// never closes the app). Web/PWA is unaffected (guarded to native only).
const HOME_ROUTES = ['/hotel/dashboard', '/admin/dashboard', '/login'];
const NativeBackButton = () => {
  const navigate = useNavigate();
  const { user } = useAuth();
  useEffect(() => {
    if (!Capacitor.isNativePlatform()) return undefined;
    let handle;
    let removed = false;
    let lastBack = 0;
    CapacitorApp.addListener('backButton', () => {
      const atHome = HOME_ROUTES.includes(window.location.pathname);
      if (!atHome) {
        // Somewhere inside the app → go back one screen (or home if no history).
        if (window.history.length > 1) navigate(-1);
        else navigate(homeFor(user), { replace: true });
        return;
      }
      // On a home screen → confirm before exiting.
      const now = Date.now();
      if (now - lastBack < 2000) {
        CapacitorApp.exitApp();
      } else {
        lastBack = now;
        toast('Press back again to exit', { id: 'back-exit', icon: '👋' });
      }
    }).then(h => { handle = h; if (removed) handle.remove(); });   // if cleanup already ran, remove at once
    return () => { removed = true; if (handle) handle.remove(); };
    // Depend on the role only (stable): homeFor needs just the role, so we don't
    // re-subscribe every time the user object identity changes on a refresh.
  }, [navigate, user?.role]);
  return null;
};

// AuthProvider wraps BrowserRouter so auth state survives route changes
const App = () => (
  <AuthProvider>
    <BrowserRouter>
      <Toaster
        position="top-right"
        toastOptions={{ style: { fontFamily: 'var(--font)', fontSize: '14px', fontWeight: 500 } }}
      />
      <AccessGuard />
      <AuthGuard />
      <NativeBackButton />
      <PushManager />
      <VisitTracker />
      <VercelAnalytics />
      <Routes>
        <Route path="/login"                  element={<PublicOnlyRoute><LoginPage /></PublicOnlyRoute>} />
        <Route path="/register"               element={<PublicOnlyRoute><RegisterPage /></PublicOnlyRoute>} />
        <Route path="/forgot-password"        element={<ForgotPasswordPage />} />
        <Route path="/reset-password/:token"  element={<ResetPasswordPage />} />
        <Route path="/guest/:qrToken"         element={<GuestLanding />} />

        <Route path="/admin/dashboard"    element={<SA><SADashboard /></SA>} />
        <Route path="/admin/summary"      element={<SA><OverallSummary /></SA>} />
        <Route path="/admin/logs"         element={<SA><ActivityLogs /></SA>} />
        <Route path="/admin/hotels"       element={<SA><SAHotelList /></SA>} />
        <Route path="/admin/paid-hotels"  element={<SA><PaidHotels /></SA>} />
        <Route path="/admin/payments"     element={<SA><PaymentHistory /></SA>} />
        <Route path="/admin/plans"        element={<SA><ManagePlans /></SA>} />
        <Route path="/admin/reminders"    element={<SA><EmailReminders /></SA>} />
        <Route path="/admin/email-settings" element={<SA><EmailSettings /></SA>} />
        <Route path="/admin/app"          element={<SA><AndroidApp /></SA>} />

        <Route path="/hotel/dashboard"         element={<HA><HotelDashboard /></HA>} />
        <Route path="/hotel/qr"                element={<HA><QRManagement /></HA>} />
        <Route path="/hotel/food"              element={<HA><FoodManagement /></HA>} />
        <Route path="/hotel/services"          element={<HA><ServiceManagement /></HA>} />
        <Route path="/hotel/service-requests"  element={<HA><ServiceRequests /></HA>} />
        <Route path="/hotel/food-orders"       element={<HA><FoodOrders /></HA>} />
        <Route path="/hotel/analytics"         element={<HA><Analytics /></HA>} />
        <Route path="/hotel/upgrade"           element={<HA><UpgradePlan /></HA>} />
        <Route path="/hotel/profile"           element={<HA><HotelProfile /></HA>} />
        <Route path="/hotel/integrations/hmx"  element={<HA><HMXIntegration /></HA>} />
        <Route path="/hotel/subscription"      element={<HA><Subscription /></HA>} />

        <Route path="/"   element={<HomeRedirect />} />
        <Route path="*"   element={<HomeRedirect />} />
      </Routes>
    </BrowserRouter>
  </AuthProvider>
);

export default App;
