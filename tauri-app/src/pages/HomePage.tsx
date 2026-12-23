import { lazy, Suspense, useCallback, useEffect, useState, useMemo, useRef } from 'react';
import type { ImperativePanelHandle } from 'react-resizable-panels';
import { useAuthStore } from '../stores/authStore';
import { useWorkspaceStore } from '../stores/workspaceStore';
import { useLoginProfilesStore } from '../stores/loginProfilesStore';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { AgentRunLiveStreamCoordinator } from '../agent-runs/AgentRunLiveStreamCoordinatorMount';
import { GraphDockComposer } from '../composer/GraphDockComposer';
import {
  ResizableHandle,
  ResizablePanel,
  ResizablePanelGroup,
} from "../../@/components/ui/resizable";
import { Sidebar } from '../components/Sidebar';
import { WorkspaceNavigator, type WorkspaceThreadNavigationModel } from '../components/navigation/WorkspaceNavigator';
import { useWorkspaces } from '../hooks/useWorkspaces';
import { useHotSendMessageDeltas } from '../hooks/useHotSendMessageDeltas';
import { AppHeader } from '../components/AppHeader';
import { useOnboardingStore } from '../stores/onboardingStore';
import { bucketCount, trackScreenViewed } from '../lib/analytics';
import { devLogLazy } from '../lib/appLogger';
import { getElapsedSinceAppStartMs, recordPerfEvent } from '../lib/perfRecorder';
import { DEFAULT_GRAPH_CHAT_SPLIT, getGraphChatRestoreSplit, readRememberedGraphChatSplit, rememberGraphChatSplit } from '../lib/graphChatSplitLayout';
import { resolveWorkspaceRouteState } from '../lib/workspaceRouteState';
import { LOGIN_PROFILES_NAVIGATION_EVENT, type LoginProfilesNavigationDetail } from '../lib/loginNavigationEvents';
import { useAppFontSizeHotkeys } from '../hotkeys/appFontSizeHotkeys';
import { useOpenSearchHotkey } from '../hotkeys/searchHotkeys';
import { useCreateThreadHotkey } from '../hotkeys/threadHotkeys';
import { useToggleTerminalDockHotkey } from '../hotkeys/terminalHotkeys';
import { useShortcutDisplayLabels } from '../hotkeys/useShortcut';
import { agentClient } from '../lib/agentClient';
import { buildAgentreePath, resolveAgentreeTargetAvailability } from '../lib/agentreeDeepLinks';
import { useToast } from '../components/Toast';
import { PanelRightClose, PanelRightOpen, X } from 'lucide-react';
import { dispatchOpenCommitTerminal } from '../lib/commitTerminalEvents';
import { resolveFocusedCommitSha } from '../lib/composerSendParent';
import { dispatchOpenModelConfiguration } from '../lib/modelConfigurationEvents';

const AdvancedSearchPanel = lazy(() => import('../components/AdvancedSearchPanel').then((module) => ({ default: module.AdvancedSearchPanel })));
const ChatInterface = lazy(() => import('../components/ChatInterface').then((module) => ({ default: module.ChatInterface })));
const FirstRunExperience = lazy(() => import('../components/onboarding/FirstRunExperience').then((module) => ({ default: module.FirstRunExperience })));
const GraphComposerDock = lazy(() => import('../components/GraphComposerDock').then((module) => ({ default: module.GraphComposerDock })));
const GraphView = lazy(() => import('../components/GraphView').then((module) => ({ default: module.GraphView })));
const KnowledgeBase = lazy(() => import('../components/KnowledgeBase/KnowledgeBase').then((module) => ({ default: module.KnowledgeBase })));
const LoginProfilesPanel = lazy(() => import('../components/logins/LoginProfilesPanel').then((module) => ({ default: module.LoginProfilesPanel })));
const OrchestrationPanel = lazy(() => import('../components/orchestration/OrchestrationPanel').then((module) => ({ default: module.OrchestrationPanel })));
const TerminalDock = lazy(() => import('../components/terminal/TerminalDock').then((module) => ({ default: module.TerminalDock })));
const TrackingDashboard = lazy(() => import('../components/TrackingDashboard').then((module) => ({ default: module.TrackingDashboard })));

function PanelLoading() {
  return (
    <div className="flex h-full items-center justify-center bg-background/80 p-6">
      <div className="w-full max-w-md space-y-3">
        <div className="app-skeleton h-8 w-40" />
        <div className="app-skeleton h-24 w-full" />
        <div className="app-skeleton h-24 w-5/6" />
      </div>
    </div>
  );
}

export function HomePage() {
  const { user } = useAuthStore();
  const [localUserId, setLocalUserId] = useState<string | null>(null);
  const {
    selectedWorkspaceId,
    focusedMessageId,
    lastFocusSource,
    lastFocusMetadata,
    selectWorkspace,
    clearSelectedWorkspace,
    isFloatingChatInputOpen,
    floatingChatInputParentId,
    closeFloatingChatInput,
    dispatchFocus,
  } = useWorkspaceStore();
  const { data: workspacesData, isLoading: isLoadingWorkspaces, isFetching: isFetchingWorkspaces } = useWorkspaces();
  const navigate = useNavigate();
  const { workspaceId } = useParams();
  const [searchParams] = useSearchParams();
  const nodeId = searchParams.get('nodeId')?.trim() || searchParams.get('messageId')?.trim() || null;
  const threadId = nodeId ? null : searchParams.get('threadId')?.trim() || null;
  const designReviewSurface = import.meta.env.DEV ? searchParams.get('designReview') : null;
  const designReviewRun = import.meta.env.DEV ? searchParams.get('designReviewRun') : null;
  const isWorkspaceDesignReview = Boolean(
    designReviewSurface && designReviewSurface !== 'auth' && designReviewSurface !== 'onboarding'
  );
  const { addToast } = useToast();
  const terminalShortcutLabel = useShortcutDisplayLabels('terminal.toggle');

  const [isSearchPanelOpen, setIsSearchPanelOpen] = useState(false);
  const [activeView, setActiveView] = useState<'chat' | 'orchestration' | 'tracking' | 'knowledge' | 'logins'>('chat');
  const [loginProviderIntent, setLoginProviderIntent] = useState<'codex' | 'claude' | 'opencode' | 'gemini' | null>(null);
  const [runtimeHealthRequestId, setRuntimeHealthRequestId] = useState(0);
  const [threadNavigationModelsByWorkspace, setThreadNavigationModelsByWorkspace] = useState<Record<string, WorkspaceThreadNavigationModel>>({});
  const [workspaceNavigatorThreadsFocused, setWorkspaceNavigatorThreadsFocused] = useState(false);
  const [isChatCollapsed, setIsChatCollapsed] = useState(true);
  const [hasTerminalTabs, setHasTerminalTabs] = useState(false);
  const [isTerminalDockVisible, setIsTerminalDockVisible] = useState(false);
  const [worktreePolicyPromptRepoPath, setWorktreePolicyPromptRepoPath] = useState<string | null>(null);
  const [allowContinueWithDefaultPolicy, setAllowContinueWithDefaultPolicy] = useState(false);
  const shellReadyLoggedRef = useRef(false);
  const handledDeepLinkTargetRef = useRef<string | null>(null);
  const reportedMissingWorkspaceRef = useRef<string | null>(null);
  const graphPanelRef = useRef<ImperativePanelHandle>(null);
  const chatPanelRef = useRef<ImperativePanelHandle>(null);
  const workspaceStagePanelRef = useRef<ImperativePanelHandle>(null);
  const terminalPanelRef = useRef<ImperativePanelHandle>(null);
  const rememberedGraphChatSplitRef = useRef(readRememberedGraphChatSplit() ?? DEFAULT_GRAPH_CHAT_SPLIT);
  const effectiveUserId = user?.id ?? localUserId;
  const effectiveUserName = user?.name || 'Local workspace';
  const hasCompletedOnboarding = useOnboardingStore((state) => state.hasCompletedForUser(effectiveUserId));
  const markCompletedOnboarding = useOnboardingStore((state) => state.markCompleted);
  const startLoginProfilesSync = useLoginProfilesStore((state) => state.startSync);
  const workspaces = workspacesData ?? [];
  useEffect(() => {
    let cancelled = false;
    agentClient.getLocalIdentity()
      .then((identity) => {
        if (!cancelled) setLocalUserId(identity.localUserId);
      })
      .catch((error) => {
        console.warn('[HomePage] Failed to load local identity:', error);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const navigateToWorkspace = useCallback((id: string, options?: { replace?: boolean; nodeId?: string | null; threadId?: string | null }) => {
    navigate(buildAgentreePath({ workspaceId: id, nodeId: options?.nodeId, threadId: options?.threadId }), { replace: options?.replace ?? false });
  }, [navigate]);
  const selectAndNavigateWorkspace = useCallback((id: string, initialFocusId?: string | null, options?: { replace?: boolean }) => {
    selectWorkspace(id, initialFocusId);
    navigateToWorkspace(id, { replace: options?.replace, nodeId: initialFocusId });
  }, [navigateToWorkspace, selectWorkspace]);
  const handleNavigatorWorkspaceSelect = useCallback((id: string, options?: { replace?: boolean }) => {
    recordPerfEvent('query.workspace-switch.selected', {
      elapsedSinceAppStartMs: getElapsedSinceAppStartMs(),
      fromWorkspaceId: selectedWorkspaceId,
      toWorkspaceId: id,
      activeView,
    }, { source: 'HomePage' });
    selectAndNavigateWorkspace(id, null, options);
  }, [activeView, selectAndNavigateWorkspace, selectedWorkspaceId]);
  devLogLazy(() => [
    `[ROUTE][HomePage] user=${!!user} workspaceIdParam=${workspaceId ?? 'none'} selectedWorkspaceId=${selectedWorkspaceId ?? 'none'} workspaces=${workspaces.length} isLoadingWorkspaces=${isLoadingWorkspaces} hasCompletedOnboarding=${user ? hasCompletedOnboarding : 'no-user'}`
  ]);
  const selectedWorkspace = useMemo(() => {
    if (!workspaces.length || !selectedWorkspaceId) return null;
    return workspaces.find((workspace) => workspace.id === selectedWorkspaceId) ?? null;
  }, [workspaces, selectedWorkspaceId]);
  const selectedThreadNavigationModel = useMemo(() => (
    selectedWorkspaceId ? threadNavigationModelsByWorkspace[selectedWorkspaceId] ?? null : null
  ), [selectedWorkspaceId, threadNavigationModelsByWorkspace]);
  const selectedWorkspaceRepoPath = selectedWorkspace
    ? selectedWorkspace.git_repo_path
      || selectedWorkspace.local_repo_path
      || selectedWorkspace.localRepoPath
      || selectedWorkspace.repo_path
      || selectedWorkspace.folderPath
      || null
    : null;
  const worktreePolicyRepoPath = worktreePolicyPromptRepoPath ?? selectedWorkspaceRepoPath;
  useHotSendMessageDeltas(selectedWorkspaceId);
  const routeState = useMemo(() => resolveWorkspaceRouteState({
    workspaceIdParam: workspaceId,
    selectedWorkspaceId,
    workspaces,
    isLoadingWorkspaces,
    isFetchingWorkspaces,
  }), [isFetchingWorkspaces, isLoadingWorkspaces, selectedWorkspaceId, workspaceId, workspaces]);
  const canOpenSelectedWorkspace = Boolean(
    selectedWorkspaceId &&
    selectedWorkspace &&
    (!workspaceId || workspaceId === selectedWorkspaceId)
  );

  useEffect(() => {
    if (!user) return;
    trackScreenViewed(hasCompletedOnboarding ? 'workspace' : 'onboarding', {
      active_view: activeView,
      has_workspace: Boolean(selectedWorkspaceId),
      workspace_count_bucket: bucketCount(workspaces.length),
    });
  }, [activeView, hasCompletedOnboarding, selectedWorkspaceId, user, workspaces.length]);

  useEffect(() => {
    const handleOpenLoginProfiles = (event: Event) => {
      const detail = (event as CustomEvent<LoginProfilesNavigationDetail>).detail;
      const provider = detail?.provider;
      const targetsRuntimeHealth = detail?.target === 'runtime-health';
      if (provider !== 'codex' && provider !== 'claude' && provider !== 'opencode' && provider !== 'gemini' && !targetsRuntimeHealth) return;
      if (provider === 'codex' || provider === 'claude' || provider === 'opencode' || provider === 'gemini') {
        setLoginProviderIntent(provider);
      }
      if (targetsRuntimeHealth) {
        setRuntimeHealthRequestId((requestId) => requestId + 1);
      }
      setActiveView('logins');
    };

    window.addEventListener(LOGIN_PROFILES_NAVIGATION_EVENT, handleOpenLoginProfiles);
    return () => window.removeEventListener(LOGIN_PROFILES_NAVIGATION_EVENT, handleOpenLoginProfiles);
  }, []);

  // Handle deep linking from URL
  useEffect(() => {
    if (routeState.type === 'wait' || routeState.type === 'none') {
      return;
    }

    if (routeState.type === 'select') {
      devLogLazy(() => [`[HomePage] URL has workspaceId: ${routeState.workspaceId}, nodeId: ${nodeId}, threadId: ${threadId}`]);
      selectWorkspace(routeState.workspaceId, nodeId);
      setActiveView('chat');
      return;
    }

    if (routeState.type === 'redirect') {
      if (workspaceId && reportedMissingWorkspaceRef.current !== workspaceId) {
        reportedMissingWorkspaceRef.current = workspaceId;
        addToast({
          title: 'Workspace not found',
          description: 'The linked workspace is unavailable. Agentree opened the closest available workspace instead.',
          variant: 'warning',
        });
      }
      selectAndNavigateWorkspace(routeState.workspaceId, null, { replace: true });
      setActiveView('chat');
      return;
    }

    if (routeState.type === 'clear') {
      if (workspaceId && reportedMissingWorkspaceRef.current !== workspaceId) {
        reportedMissingWorkspaceRef.current = workspaceId;
        addToast({
          title: 'Workspace not found',
          description: 'The linked workspace is unavailable, and there is no local workspace to open.',
          variant: 'warning',
        });
      }
      clearSelectedWorkspace();
      if (workspaceId) {
        navigate('/', { replace: true });
      }
    }
  }, [addToast, clearSelectedWorkspace, navigate, nodeId, routeState, selectAndNavigateWorkspace, selectWorkspace, threadId, workspaceId]);

  useEffect(() => {
    if (!workspaceId || selectedWorkspaceId !== workspaceId || routeState.type === 'wait' || routeState.type === 'redirect' || routeState.type === 'clear') return;

    if (nodeId) {
      if (selectedThreadNavigationModel?.workspaceId !== workspaceId) return;
      const targetKey = `${workspaceId}:node:${nodeId}`;
      if (handledDeepLinkTargetRef.current === targetKey) return;
      const availableTargets = {
        messageIds: selectedThreadNavigationModel.messageIds,
        threadIds: new Set(selectedThreadNavigationModel.threadItems.map((item) => item.threadRootId)),
      };
      const availability = resolveAgentreeTargetAvailability({ nodeId }, availableTargets, selectedThreadNavigationModel.messagesReady);
      if (availability === 'pending') return;
      handledDeepLinkTargetRef.current = targetKey;
      if (availability === 'available') {
        dispatchFocus({ messageId: nodeId, source: 'system', metadata: { reason: 'deep-link' } });
        return;
      }

      dispatchFocus({ messageId: null, source: 'system', metadata: { reason: 'deep-link-target-missing' } });
      navigateToWorkspace(workspaceId, { replace: true });
      addToast({
        title: 'Node not found',
        description: 'The linked node is unavailable. Agentree opened its workspace instead.',
        variant: 'warning',
      });
      return;
    }

    if (threadId) {
      if (selectedThreadNavigationModel?.workspaceId !== workspaceId) return;
      const targetKey = `${workspaceId}:thread:${threadId}`;
      if (handledDeepLinkTargetRef.current === targetKey) return;
      const availability = resolveAgentreeTargetAvailability({ threadId }, {
        messageIds: selectedThreadNavigationModel.messageIds,
        threadIds: new Set(selectedThreadNavigationModel.threadItems.map((item) => item.threadRootId)),
      }, selectedThreadNavigationModel.messagesReady);
      if (availability === 'pending') return;
      handledDeepLinkTargetRef.current = targetKey;
      if (availability === 'available') {
        selectedThreadNavigationModel.onThreadFocus(threadId);
        return;
      }

      navigateToWorkspace(workspaceId, { replace: true });
      addToast({
        title: 'Thread not found',
        description: 'The linked thread is unavailable. Agentree opened its workspace instead.',
        variant: 'warning',
      });
    }
  }, [addToast, dispatchFocus, navigateToWorkspace, nodeId, routeState.type, selectedThreadNavigationModel, selectedWorkspaceId, threadId, workspaceId]);

  useEffect(() => {
    if (!effectiveUserId || hasCompletedOnboarding || workspaces.length === 0) return;
    markCompletedOnboarding(effectiveUserId, selectedWorkspaceId ?? workspaces[0]?.id ?? null);
  }, [effectiveUserId, hasCompletedOnboarding, markCompletedOnboarding, selectedWorkspaceId, workspaces]);

  useEffect(() => {
    if (!effectiveUserId) return undefined;
    return startLoginProfilesSync();
  }, [effectiveUserId, startLoginProfilesSync]);

  useOpenSearchHotkey(() => {
    setIsSearchPanelOpen(true);
  });
  useAppFontSizeHotkeys();

  // Handle navigation to message from search results
  const handleNavigateToMessage = (messageId: string, workspaceId: string) => {
    selectAndNavigateWorkspace(workspaceId, messageId);
    setIsSearchPanelOpen(false);
    setActiveView('chat'); // Switch to chat view
  };

  const handleRepositoryConnected = useCallback((repoPath: string) => {
    setAllowContinueWithDefaultPolicy(false);
    setWorktreePolicyPromptRepoPath(repoPath);
  }, []);

  const handleOnboardingRepositoryConnected = useCallback((repoPath: string) => {
    setAllowContinueWithDefaultPolicy(true);
    setWorktreePolicyPromptRepoPath(repoPath);
  }, []);

  const handleThreadNavigationModelChange = useCallback((model: WorkspaceThreadNavigationModel | null) => {
    if (!model) {
      return;
    }
    recordPerfEvent('query.workspace-switch.thread-navigation-received', {
      elapsedSinceAppStartMs: getElapsedSinceAppStartMs(),
      selectedWorkspaceId: useWorkspaceStore.getState().selectedWorkspaceId,
      modelWorkspaceId: model.workspaceId,
      threadCount: model.threadItems.length,
    }, { source: 'HomePage' });
    if (!model.workspaceId) return;
    setThreadNavigationModelsByWorkspace((current) => (
      current[model.workspaceId as string] === model
        ? current
        : { ...current, [model.workspaceId as string]: model }
    ));
  }, []);

  useEffect(() => {
    if (!selectedThreadNavigationModel) return;
    recordPerfEvent('query.workspace-switch.home-model-state', {
      elapsedSinceAppStartMs: getElapsedSinceAppStartMs(),
      selectedWorkspaceId,
      modelWorkspaceId: selectedThreadNavigationModel.workspaceId,
      accepted: selectedThreadNavigationModel.workspaceId === selectedWorkspaceId,
      threadCount: selectedThreadNavigationModel.threadItems.length,
    }, { source: 'HomePage' });
  }, [selectedThreadNavigationModel, selectedWorkspaceId]);

  const handleNavigatorThreadOpen = useCallback((threadRootId: string) => {
    setActiveView('chat');
    selectedThreadNavigationModel?.onThreadFocus(threadRootId);
    if (selectedWorkspaceId) navigateToWorkspace(selectedWorkspaceId, { threadId: threadRootId });
  }, [navigateToWorkspace, selectedThreadNavigationModel, selectedWorkspaceId]);

  const handleNavigatorCreateThread = useCallback(() => {
    setActiveView('chat');
    selectedThreadNavigationModel?.onCreateThread();
  }, [selectedThreadNavigationModel]);

  useCreateThreadHotkey({
    enabled: activeView === 'chat'
      && Boolean(selectedThreadNavigationModel)
      && !selectedThreadNavigationModel?.createThreadDisabled,
    createThread: handleNavigatorCreateThread,
  });

  const handleWorktreePolicyOpenChange = useCallback((open: boolean) => {
    if (!open) {
      setWorktreePolicyPromptRepoPath(null);
      setAllowContinueWithDefaultPolicy(false);
    }
  }, []);

  const handleGraphChatLayout = useCallback((layout: number[]) => {
    const rememberedSplit = rememberGraphChatSplit(layout);
    if (rememberedSplit) {
      rememberedGraphChatSplitRef.current = rememberedSplit;
    }

    setIsChatCollapsed(layout[1] <= 1);
  }, []);

  const restoreChatPanel = useCallback(() => {
    const [graphPercent, chatPercent] = getGraphChatRestoreSplit(rememberedGraphChatSplitRef.current);
    graphPanelRef.current?.resize(graphPercent);
    chatPanelRef.current?.resize(chatPercent);
    setIsChatCollapsed(false);
    recordPerfEvent('workspace.chat-panel-restored', {
      selectedWorkspaceId,
      activeView,
    }, { source: 'HomePage' });
  }, [activeView, selectedWorkspaceId]);

  const toggleChatPanelCollapsed = useCallback(() => {
    if (isChatCollapsed) {
      restoreChatPanel();
      return;
    }

    const currentGraphPercent = graphPanelRef.current?.getSize();
    const currentChatPercent = chatPanelRef.current?.getSize();
    if (currentGraphPercent !== undefined && currentChatPercent !== undefined) {
      const rememberedSplit = rememberGraphChatSplit([currentGraphPercent, currentChatPercent]);
      if (rememberedSplit) {
        rememberedGraphChatSplitRef.current = rememberedSplit;
      }
    }

    chatPanelRef.current?.collapse();
    graphPanelRef.current?.resize(100);
    setIsChatCollapsed(true);
    recordPerfEvent('workspace.chat-panel-hidden', {
      selectedWorkspaceId,
      activeView,
    }, { source: 'HomePage' });
  }, [activeView, isChatCollapsed, restoreChatPanel, selectedWorkspaceId]);

  useEffect(() => {
    if (!designReviewSurface || designReviewSurface === 'auth' || designReviewSurface === 'onboarding') return;

    setActiveView('chat');
    setIsSearchPanelOpen(designReviewSurface === 'panels');
    if (designReviewSurface === 'graph' && !isChatCollapsed) {
      toggleChatPanelCollapsed();
    } else if (designReviewSurface === 'chat' || designReviewSurface === 'nodes') {
      restoreChatPanel();
    }

    if (designReviewSurface === 'controls') {
      const timer = window.setTimeout(() => dispatchOpenModelConfiguration('codex'), 0);
      return () => window.clearTimeout(timer);
    }
  }, [designReviewRun]); // eslint-disable-line react-hooks/exhaustive-deps -- the run token intentionally replays the requested destination

  const showTerminalDock = useCallback(() => {
    setIsTerminalDockVisible(true);
    window.requestAnimationFrame(() => {
      if ((terminalPanelRef.current?.getSize() ?? 0) < 10) {
        workspaceStagePanelRef.current?.resize(68);
        terminalPanelRef.current?.resize(32);
      }
    });
  }, []);

  const hideTerminalDock = useCallback(() => {
    setIsTerminalDockVisible(false);
    window.requestAnimationFrame(() => {
      terminalPanelRef.current?.collapse();
      workspaceStagePanelRef.current?.resize(100);
    });
  }, []);

  const handleTerminalTabsChange = useCallback((hasTabs: boolean) => {
    setHasTerminalTabs(hasTabs);
    if (!hasTabs) hideTerminalDock();
  }, [hideTerminalDock]);

  const toggleOrOpenTerminalDock = useCallback(() => {
    if (hasTerminalTabs) {
      if (isTerminalDockVisible) hideTerminalDock();
      else showTerminalDock();
      return;
    }

    if (!selectedWorkspaceRepoPath) {
      addToast({
        title: 'Terminal unavailable',
        description: 'This workspace does not have a local repository path.',
        variant: 'warning',
      });
      return;
    }

    const commitSha = resolveFocusedCommitSha({
      focusedMessageId,
      lastFocusSource,
      lastFocusMetadata,
    });
    if (!commitSha) {
      addToast({
        title: 'Select a commit first',
        description: `Focus a commit in the graph, then press ${terminalShortcutLabel} to open its terminal.`,
        variant: 'info',
      });
      return;
    }

    dispatchOpenCommitTerminal({ repoPath: selectedWorkspaceRepoPath, commitSha });
  }, [
    addToast,
    focusedMessageId,
    hasTerminalTabs,
    hideTerminalDock,
    isTerminalDockVisible,
    lastFocusMetadata,
    lastFocusSource,
    selectedWorkspaceRepoPath,
    showTerminalDock,
    terminalShortcutLabel,
  ]);

  useToggleTerminalDockHotkey(toggleOrOpenTerminalDock);

  if (!effectiveUserId) {
    return <PanelLoading />;
  }

  if ((designReviewSurface === 'onboarding' || (!hasCompletedOnboarding && !isWorkspaceDesignReview)) && !isLoadingWorkspaces) {
    devLogLazy(() => ['[ROUTE][HomePage] Rendering FirstRunExperience']);
    return (
      <Suspense fallback={<PanelLoading />}>
        <FirstRunExperience
          userName={effectiveUserName}
          workspaces={workspaces}
          onSelectWorkspace={(workspaceId) => selectAndNavigateWorkspace(workspaceId, null, { replace: true })}
          onComplete={(workspaceId) => markCompletedOnboarding(effectiveUserId, workspaceId)}
          onRepositoryConnected={handleOnboardingRepositoryConnected}
          reviewMode={designReviewSurface === 'onboarding'}
        />
      </Suspense>
    );
  }

  if (!shellReadyLoggedRef.current) {
    shellReadyLoggedRef.current = true;
    recordPerfEvent('app.workspace-shell-ready', {
      elapsedSinceAppStartMs: getElapsedSinceAppStartMs(),
      workspaceCount: workspaces.length,
      selectedWorkspaceId,
      activeView,
    }, { source: 'HomePage' });
  }

  devLogLazy(() => ['[ROUTE][HomePage] Rendering main workspace shell']);
  return (
    <div data-design-scope="shell" data-design-part="workspace-shell" className="app-shell-background flex h-[100dvh] w-full flex-col overflow-hidden antialiased">
      <AgentRunLiveStreamCoordinator />
      <AppHeader
        selectedWorkspaceId={selectedWorkspaceId}
        selectedWorkspaceName={selectedWorkspace?.name || null}
        selectedWorkspaceCloudSyncEnabled={Boolean(
          selectedWorkspace?.cloud_backup_enabled ?? selectedWorkspace?.cloudBackupEnabled
        )}
        hasTerminalTabs={hasTerminalTabs}
        isTerminalDockVisible={isTerminalDockVisible}
        terminalShortcutLabel={terminalShortcutLabel}
        onOpenSearch={() => setIsSearchPanelOpen(true)}
        onToggleTerminalDock={toggleOrOpenTerminalDock}
      />

      <div data-design-part="shell-body" className="app-shell-content flex min-h-0 flex-1 overflow-hidden">
        <Sidebar
          activeView={activeView}
          onViewChange={setActiveView}
          selectedWorkspaceId={selectedWorkspaceId}
          selectedWorkspaceName={selectedWorkspace?.name || null}
          selectedWorkspaceRepoPath={worktreePolicyRepoPath}
          worktreePolicyOpen={worktreePolicyPromptRepoPath ? true : undefined}
          onWorktreePolicyOpenChange={worktreePolicyPromptRepoPath ? handleWorktreePolicyOpenChange : undefined}
          allowContinueWithDefaultPolicy={allowContinueWithDefaultPolicy}
        />
        <div className={activeView === 'chat' ? 'contents' : 'hidden'} aria-hidden={activeView !== 'chat'}>
          <WorkspaceNavigator
            selectedWorkspaceId={selectedWorkspaceId}
            activeView={activeView}
            onSelectWorkspace={handleNavigatorWorkspaceSelect}
            onOpenThread={handleNavigatorThreadOpen}
            onCreateThread={handleNavigatorCreateThread}
            onRepositoryConnected={handleRepositoryConnected}
            threadNavigation={selectedThreadNavigationModel}
            threadsFocused={workspaceNavigatorThreadsFocused}
            onThreadsFocusedChange={setWorkspaceNavigatorThreadsFocused}
          />
        </div>

        <main data-design-part="workspace-stage" className="app-shell-stage flex h-full min-w-0 flex-1 flex-col overflow-hidden" aria-label="Agentree workspace shell">
          <ResizablePanelGroup direction="vertical" className="min-h-0 w-full flex-1 border-0">
            <ResizablePanel
              id="workspace-stage"
              order={1}
              ref={workspaceStagePanelRef}
              defaultSize={100}
              minSize={30}
            >
              <div className="relative h-full min-h-0 overflow-hidden">
          {canOpenSelectedWorkspace ? (
              <div
                className={`absolute inset-0 h-full ${activeView === 'chat' ? 'opacity-100' : 'pointer-events-none opacity-0'}`}
                aria-hidden={activeView !== 'chat'}
                inert={activeView !== 'chat'}
              >
                <ResizablePanelGroup
                  direction="horizontal"
                  className="min-h-0 w-full flex-1 border-0"
                  onLayout={handleGraphChatLayout}
                >
                  <ResizablePanel
                    ref={graphPanelRef}
                    defaultSize={isChatCollapsed ? 100 : rememberedGraphChatSplitRef.current[0]}
                    minSize={0}
                    collapsible={true}
                  >
                    {/* Left Panel: Graph View */}
                    <div className="relative flex min-w-0 flex-col h-full">
                      <div className="flex-1 min-w-0 overflow-hidden">
                        <Suspense fallback={<PanelLoading />}>
                          <GraphView onThreadNavigationModelChange={handleThreadNavigationModelChange} />
                        </Suspense>
                      </div>
                      <Suspense fallback={null}>
                        <GraphComposerDock
                          isVisible={isChatCollapsed}
                        />
                      </Suspense>
                    </div>
                  </ResizablePanel>
                  <ResizableHandle className="app-resizable-handle">
                    <button
                      type="button"
                      onClick={toggleChatPanelCollapsed}
                      className={`app-split-handle group ${isChatCollapsed ? 'h-10 w-10 -translate-x-2' : 'h-7 w-4 -translate-x-2'}`}
                      aria-label={isChatCollapsed ? 'Restore chat panel' : 'Hide chat panel'}
                      title={isChatCollapsed ? 'Restore chat panel' : 'Hide chat panel'}
                    >
                      {isChatCollapsed ? (
                        <PanelRightOpen className={`${isChatCollapsed ? 'h-4 w-4' : 'h-3.5 w-3.5'} transition-transform duration-200 [transition-timing-function:cubic-bezier(0.2,0,0,1)] motion-reduce:transition-none group-hover:translate-x-0.5`} />
                      ) : (
                        <PanelRightClose className="h-3.5 w-3.5 transition-transform duration-200 [transition-timing-function:cubic-bezier(0.2,0,0,1)] motion-reduce:transition-none group-hover:-translate-x-0.5" />
                      )}
                    </button>
                  </ResizableHandle>
                  <ResizablePanel
                    ref={chatPanelRef}
                    defaultSize={isChatCollapsed ? 0 : rememberedGraphChatSplitRef.current[1]}
                    minSize={0}
                    collapsible={true}
                    collapsedSize={0}
                  >
                    {/* Right Panel: Chat */}
                    <div data-design-part="chat-pane" className="flex h-full min-w-0 flex-col overflow-hidden border-l border-[hsl(var(--app-border)/0.72)] bg-[hsl(var(--app-panel)/0.96)] dark:border-white/10">
                      {!isChatCollapsed && (
                        <div className="flex-1 min-w-0 overflow-hidden">
                          <Suspense fallback={<PanelLoading />}>
                            <ChatInterface
                              key={selectedWorkspaceId}
                              onMarkThreadDone={(threadRootId) => selectedThreadNavigationModel?.onThreadDoneChange(threadRootId, true)}
                            />
                          </Suspense>
                        </div>
                      )}
                    </div>
                  </ResizablePanel>
                </ResizablePanelGroup>
              </div>
            ) : activeView === 'chat' ? (
              <div data-design-scope="panels" className="app-view-surface flex h-full items-center justify-center px-6">
                <div data-design-part="empty-workspace" className="max-w-sm border-y border-[hsl(var(--app-border)/0.68)] py-6 text-center dark:border-white/10">
                  <div className="text-sm font-semibold text-foreground">No workspace selected</div>
                  <p className="mt-1.5 text-sm leading-5 text-muted-foreground">
                    Choose a workspace in the navigator to load its graph, chat, and merge history.
                  </p>
                </div>
              </div>
            ) : null}
          {activeView === 'chat' ? null : activeView === 'orchestration' ? (
            <div data-design-scope="panels" data-design-part="workspace-view" className="app-view-surface h-full w-full overflow-auto p-4">
              <div className="app-view-frame mx-auto flex h-full w-full max-w-6xl flex-col">
                <header data-design-part="workspace-view-header" className="app-view-header mb-3 border-b border-[hsl(var(--app-border)/0.68)] pb-3 dark:border-white/10">
                  <div className="min-w-0">
                    <p data-design-part="before-panel-kicker" className="hidden">Workspace orchestration</p>
                    <h1 data-design-part="workspace-view-title" className="text-balance text-lg font-semibold tracking-[-0.02em] text-foreground">Orchestration</h1>
                    <p data-design-part="workspace-view-description" className="mt-1 max-w-2xl text-pretty text-sm leading-5 text-muted-foreground">
                      Create reusable prompts for graph workflows.
                    </p>
                  </div>
                </header>
                <div className="min-h-0 flex-1 overflow-hidden">
                  <Suspense fallback={<PanelLoading />}>
                    <OrchestrationPanel />
                  </Suspense>
                </div>
              </div>
            </div>
          ) : activeView === 'tracking' ? (
            <div data-design-scope="panels" data-design-part="workspace-view" className="app-view-surface h-full w-full overflow-auto p-4">
              <Suspense fallback={<PanelLoading />}>
                <TrackingDashboard workspace={selectedWorkspace} />
              </Suspense>
            </div>
          ) : activeView === 'logins' ? (
            <Suspense fallback={<PanelLoading />}>
              <LoginProfilesPanel
                initialProvider={loginProviderIntent}
                runtimeHealthRequestId={runtimeHealthRequestId}
              />
            </Suspense>
          ) : (
            <div data-design-scope="panels" data-design-part="workspace-view" className="app-view-surface h-full w-full p-4">
              <div className="app-view-frame mx-auto flex h-full w-full max-w-6xl flex-col">
                <header data-design-part="workspace-view-header" className="app-view-header mb-3 border-b border-[hsl(var(--app-border)/0.68)] pb-3 dark:border-white/10">
                  <div className="min-w-0">
                    <p data-design-part="before-panel-kicker" className="hidden">Workspace context</p>
                    <h1 data-design-part="workspace-view-title" className="text-balance text-lg font-semibold tracking-[-0.02em] text-foreground">Knowledge base</h1>
                    <p data-design-part="workspace-view-description" className="mt-1 max-w-2xl text-pretty text-sm leading-5 text-muted-foreground">
                      Project documents and references for this workspace.
                    </p>
                  </div>
                </header>
                <div data-design-part="workspace-view-content" className="min-h-0 flex-1 overflow-hidden">
                  <Suspense fallback={<PanelLoading />}>
                    <KnowledgeBase />
                  </Suspense>
                </div>
              </div>
            </div>
          )}
              </div>
            </ResizablePanel>
            <ResizableHandle
              className={isTerminalDockVisible
                ? 'h-1.5 cursor-row-resize bg-[hsl(var(--app-border)/0.72)] after:h-2 hover:bg-[hsl(var(--app-accent)/0.34)] dark:bg-white/10 dark:hover:bg-white/25'
                : 'pointer-events-none h-0 bg-transparent after:h-0'}
              aria-hidden={!isTerminalDockVisible}
            />
            <ResizablePanel
              id="commit-terminal-dock"
              order={2}
              ref={terminalPanelRef}
              defaultSize={0}
              minSize={18}
              maxSize={70}
              collapsible
              collapsedSize={0}
              onCollapse={() => setIsTerminalDockVisible(false)}
              onExpand={() => setIsTerminalDockVisible(true)}
            >
              <Suspense fallback={<PanelLoading />}>
                <TerminalDock
                  onRequestShow={showTerminalDock}
                  onTabsChange={handleTerminalTabsChange}
                />
              </Suspense>
            </ResizablePanel>
          </ResizablePanelGroup>
        </main>
      </div>

      {isFloatingChatInputOpen && floatingChatInputParentId && (
        <div className="fixed inset-x-0 bottom-5 z-[70] flex justify-center px-4 pointer-events-none">
          <div data-design-part="floating-reply" className="pointer-events-auto w-full max-w-3xl rounded-xl border border-[hsl(var(--app-border)/0.72)] bg-[hsl(var(--app-panel)/0.96)] p-3 shadow-[0_24px_64px_-32px_hsl(var(--foreground)/0.5)] ring-1 ring-black/5 backdrop-blur-xl dark:border-white/10 dark:ring-white/10">
            <div className="mb-2 flex items-center justify-between gap-3 px-1">
              <div className="min-w-0 text-xs font-medium text-muted-foreground">
                Quick reply
              </div>
              <button
                type="button"
                onClick={closeFloatingChatInput}
                data-design-part="floating-reply-close"
                className="flex h-10 w-10 items-center justify-center rounded-lg text-muted-foreground transition-colors duration-150 hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring dark:hover:bg-white/10"
                aria-label="Close floating reply input"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <GraphDockComposer
              surface="floating-reply"
              parentMessageIdOverride={floatingChatInputParentId}
              autoFocus
              onRequestClose={closeFloatingChatInput}
              onSendComplete={closeFloatingChatInput}
            />
          </div>
        </div>
      )}

      {/* Advanced Search Panel */}
      <Suspense fallback={null}>
        <AdvancedSearchPanel
          isOpen={isSearchPanelOpen}
          onClose={() => setIsSearchPanelOpen(false)}
          onNavigateToMessage={handleNavigateToMessage}
        />
      </Suspense>

    </div>
  );
}
