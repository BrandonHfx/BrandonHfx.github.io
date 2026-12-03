import { useState } from 'react'
import { Host } from './Host'
import { Player } from './Player'

type View = 'home' | 'host' | 'join'

export default function App() {
  const params = new URLSearchParams(window.location.search)
  const roomFromLink = (params.get('room') ?? '').toUpperCase()
  const [view, setView] = useState<View>(roomFromLink ? 'join' : 'home')

  return (
    <>
      <header className="site-header">
        <nav className="site-nav" aria-label="Main">
          <a className="brand" href="/portfolio">Brandon Sears</a>
          <div className="nav-links">
            <a href="/portfolio">Portfolio</a>
            {view !== 'home' && <button className="link-button" onClick={() => setView('home')}>Quiz home</button>}
          </div>
        </nav>
      </header>

      <main className="wrap">
        <section className="hero">
          <span className="pill">Live quiz</span>
          <h1>Quiz rooms</h1>
          <p className="muted">
            The host runs the quiz from their own browser. Players join from any device with the room link and password.
          </p>
        </section>

        {view === 'home' && (
          <div className="choice-grid">
            <button className="choice" onClick={() => setView('host')}>
              <strong>Host a quiz</strong>
              <span>Write questions, open a room, and score answers as they come in.</span>
            </button>
            <button className="choice" onClick={() => setView('join')}>
              <strong>Join a quiz</strong>
              <span>Enter a room code, your name and the password.</span>
            </button>
          </div>
        )}

        {view === 'host' && <Host />}
        {view === 'join' && <Player initialCode={roomFromLink} />}
      </main>

      <footer className="site-footer">Quizzes run in the browser. The relay forwards messages and does not store quiz data.</footer>
    </>
  )
}
