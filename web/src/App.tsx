import { api } from './api';
import { useApp } from './state';
import { useRoute, type Route } from './router';
import { Icon, PasswordPrompt } from './ui';
import { Login } from './views/Login';
import { Chats } from './views/Chats';
import { ChatScreen } from './views/ChatScreen';
import { StoryScreen } from './views/StoryScreen';
import { Library } from './views/Library';
import { AssistantList, AssistantThreadScreen } from './views/Assistant';
import { Create } from './views/Create';
import { Settings } from './views/Settings';

const tabs: { route: Route['name']; href: string; label: string; icon: 'chats' | 'people' | 'gear' | 'sparkle' | 'image' }[] = [
  { route: 'chats', href: '#/chats', label: 'Chats', icon: 'chats' },
  { route: 'library', href: '#/library', label: 'Library', icon: 'people' },
  { route: 'create', href: '#/create', label: 'Create', icon: 'image' },
  { route: 'assistant', href: '#/assistant', label: 'Assistant', icon: 'sparkle' },
  { route: 'settings', href: '#/settings', label: 'Settings', icon: 'gear' },
];

export function App() {
  const { me, ready, covered } = useApp();
  const route = useRoute();

  let content;
  // Wait at the start if there's no saved login yet (it may be coming back from the server's cookie).
  if (!ready && (!me || !api.token)) content = <div className="splash" />;
  else if (!me) content = <Login />;
  else {
    const inChat = route.name === 'chat' || route.name === 'story' || route.name === 'assistantThread';
    content = (
      <div className={`shell${inChat ? ' in-chat' : ''}`}>
        <div className="shell-content">
          {route.name === 'chats' && <Chats />}
          {route.name === 'chat' && <ChatScreen id={route.id} />}
          {route.name === 'story' && <StoryScreen id={route.id} />}
          {route.name === 'library' && <Library section={route.section} />}
          {route.name === 'create' && <Create />}
          {route.name === 'settings' && <Settings />}
          {route.name === 'assistant' && <AssistantList />}
          {route.name === 'assistantThread' && <AssistantThreadScreen id={route.id} />}
        </div>
        {!inChat && (
          <nav className="tabbar">
            {tabs.map((t) => (
              <a key={t.route} href={t.href} className={route.name === t.route ? 'current' : ''}>
                <Icon name={t.icon} />
                <span>{t.label}</span>
              </a>
            ))}
          </nav>
        )}
        <PasswordPrompt />
      </div>
    );
  }

  return (
    <>
      {content}
      {/* Blank cover whenever the page is hidden, so nothing shows in the app switcher. */}
      {covered && <div className="cover" />}
    </>
  );
}
