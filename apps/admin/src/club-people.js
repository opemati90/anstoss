/* Players page: pick a club, then see and manage the people in it. No account data is stored locally. */
function createClubPeople(root, fetchAdmin) {
  const escape = (value) =>
    String(value ?? '').replace(
      /[&<>"']/g,
      (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char],
    )
  const roleNames = { OWNER: 'Owner', ADMIN: 'Admin', COACH: 'Coach', PLAYER: 'Player', PARENT: 'Parent' }
  const groupTitles = { OWNER: 'Owner', ADMIN: 'Admins', COACH: 'Coaches', PLAYER: 'Players', PARENT: 'Parents' }
  const pretty = (value) => String(value || '').toLowerCase().replace(/_/g, ' ')
  const teamRoleNames = { HEAD_COACH: 'Head coach', ASSISTANT_COACH: 'Assistant coach', PLAYER: 'Player' }
  const state = { search: '', clubs: [], total: 0, selected: '', detail: null, filter: '', confirm: '', busy: false }
  let listRequest = 0
  let detailRequest = 0
  let searchTimer

  root.innerHTML = `<div class="people-layout">
    <aside class="people-clubs" aria-label="Clubs">
      <label class="people-search"><span>Find a club</span><input class="text-input" type="search" data-club-search maxlength="120" autocomplete="off" placeholder="Name, city or slug" /></label>
      <p class="muted-line" data-club-count role="status" aria-live="polite"></p>
      <ul class="people-club-list" data-club-list></ul>
    </aside>
    <section class="people-detail" data-detail aria-live="polite"></section>
  </div>`
  const search = root.querySelector('[data-club-search]')
  const clubCount = root.querySelector('[data-club-count]')
  const clubList = root.querySelector('[data-club-list]')
  const detail = root.querySelector('[data-detail]')

  const date = (value) => new Intl.DateTimeFormat('de-DE').format(new Date(value))
  const who = (user) => escape(user?.name || user?.email || 'Unnamed')
  const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`

  function syncUrl() {
    const params = new URLSearchParams()
    if (state.selected) params.set('clubId', state.selected)
    const query = params.toString()
    history.replaceState(null, '', `#/players${query ? `?${query}` : ''}`)
  }

  async function loadClubs() {
    const mine = ++listRequest
    clubCount.textContent = 'Loading clubs…'
    try {
      const params = new URLSearchParams({ limit: '100' })
      if (state.search) params.set('search', state.search)
      const data = await fetchAdmin(`/admin/club-overview?${params}`)
      if (mine !== listRequest) return
      state.clubs = data.rows
      state.total = data.total
      renderClubs()
    } catch (error) {
      if (mine !== listRequest) return
      clubCount.textContent = error.message || String(error)
    }
  }

  function renderClubs() {
    clubCount.textContent = state.total
      ? `${plural(state.total, 'club', 'clubs')}${state.total > state.clubs.length ? `, showing ${state.clubs.length}. Search to narrow.` : ''}`
      : 'No clubs match.'
    clubList.innerHTML = state.clubs
      .map((club) => {
        const people = club.counts.players + club.counts.coaches + club.counts.admins + club.counts.parents
        const waiting = club.counts.pendingRequests
        return `<li><button type="button" class="people-club${club.id === state.selected ? ' is-selected' : ''}" data-club="${escape(club.id)}" aria-pressed="${club.id === state.selected}">
          <span class="people-club-name">${escape(club.name)}</span>
          <span class="people-club-meta">${escape(club.city || 'No city')} · ${plural(people, 'person', 'people')} · ${plural(club.counts.teams, 'team', 'teams')}</span>
          ${waiting ? `<span class="badge badge--plus">${waiting} waiting</span>` : ''}
        </button></li>`
      })
      .join('')
  }

  async function openClub(clubId, { keepFilter = false } = {}) {
    state.selected = clubId
    state.confirm = ''
    if (!keepFilter) state.filter = ''
    syncUrl()
    renderClubs()
    await loadDetail()
  }

  async function loadDetail(message) {
    if (!state.selected) {
      detail.innerHTML = `<div class="panel people-empty"><h2>Pick a club</h2><p class="lede">Choose a club on the left to see its players, coaches and admins, and anyone waiting to join.</p></div>`
      return
    }
    const mine = ++detailRequest
    if (!state.detail) detail.innerHTML = `<div class="panel"><p class="lede">Loading…</p></div>`
    try {
      const data = await fetchAdmin(`/admin/clubs/${encodeURIComponent(state.selected)}/people`)
      if (mine !== detailRequest) return
      state.detail = data
      renderDetail(message)
    } catch (error) {
      if (mine !== detailRequest) return
      state.detail = null
      detail.innerHTML = `<div class="panel"><h2>Could not load this club</h2><p class="lede">${escape(error.message || String(error))}</p></div>`
    }
  }

  function checklist(club) {
    const row = state.clubs.find((c) => c.id === club.id)
    if (!row) return ''
    const steps = [
      [row.setup.hasTeam, 'Create a team'],
      [row.setup.everyTeamHasCoach, 'Give every team a coach'],
      [row.setup.hasPlayers, 'Add players'],
      [row.setup.hasInviteLink, 'Share an invite link'],
    ]
    if (steps.every(([done]) => done)) return ''
    return `<div class="panel panel--soft people-steps"><h3>Getting this club started</h3><ul>${steps
      .map(([done, label]) => `<li class="${done ? 'is-done' : ''}"><span aria-hidden="true">${done ? '✓' : '○'}</span> ${escape(label)}</li>`)
      .join('')}</ul></div>`
  }

  function requestsBlock(data) {
    if (!data.pendingRequests.length) return ''
    return `<div class="panel people-requests"><div class="panel-head"><h2>Waiting to join (${data.pendingRequests.length})</h2></div>
      <ul class="people-rows">${data.pendingRequests
        .map(
          (r) => `<li class="people-row">
          <div class="people-who"><strong>${who(r.user)}</strong><span class="muted-line">${escape(r.user?.email || '')} · wants to join as ${escape(pretty(roleNames[r.role] || r.role || 'player'))}${r.team ? ` · ${escape(r.team.displayName)}` : ''} · ${date(r.createdAt)}</span>${r.message ? `<span class="muted-line">“${escape(r.message)}”</span>` : ''}</div>
          <div class="people-actions">
            <button class="pill pill--dark" type="button" data-decide="APPROVE" data-request="${escape(r.id)}" data-revision="${r.revision}">Approve</button>
            <button class="pill" type="button" data-decide="REJECT" data-request="${escape(r.id)}" data-revision="${r.revision}">Decline</button>
          </div></li>`,
        )
        .join('')}</ul></div>`
  }

  function memberRow(m) {
    const teams = m.teams.length
      ? m.teams.map((t) => `${escape(t.teamName)} (${escape(teamRoleNames[t.role] || t.role)})`).join(', ')
      : 'No team'
    const owner = m.role === 'OWNER'
    const confirming = state.confirm === m.userId
    const roleOptions = ['ADMIN', 'COACH', 'PLAYER', 'PARENT']
      .map((role) => `<option value="${role}"${role === m.role ? ' selected' : ''}>${roleNames[role]}</option>`)
      .join('')
    const controls = owner
      ? '<span class="badge">Owner</span>'
      : confirming
        ? `<span class="people-confirm">Remove ${who(m)} from this club? This permanently deletes their RSVPs, documents and consent records.</span>
           <button class="pill pill--danger" type="button" data-remove-yes="${escape(m.userId)}">Yes, remove</button>
           <button class="pill" type="button" data-remove-no>Cancel</button>`
        : `<label class="people-role"><span class="visually-hidden">Role for ${who(m)}</span><select class="text-input" data-role-for="${escape(m.userId)}">${roleOptions}</select></label>
           <button class="pill" type="button" data-remove="${escape(m.userId)}">Remove</button>`
    return `<li class="people-row">
      <div class="people-who"><strong>${who(m)}</strong>${m.deleted ? ' <span class="badge badge--deleted">Deleted account</span>' : ''}<span class="muted-line">${escape(m.email || '')} · ${teams}${m.operationalRoles?.length ? ` · ${escape(pretty(m.operationalRoles.join(', ')))}` : ''}</span></div>
      <div class="people-actions">${controls}</div></li>`
  }

  function peopleBlock(data) {
    const needle = state.filter.trim().toLowerCase()
    const members = needle
      ? data.members.filter((m) => `${m.name || ''} ${m.email || ''}`.toLowerCase().includes(needle))
      : data.members
    const groups = ['OWNER', 'ADMIN', 'COACH', 'PLAYER', 'PARENT']
      .map((role) => ({ role, rows: members.filter((m) => m.role === role) }))
      .filter((g) => g.rows.length)
    const body = groups.length
      ? groups
          .map(
            (g) => `<h3 class="people-group">${groupTitles[g.role]} <span class="people-group-count">${g.rows.length}</span></h3><ul class="people-rows">${g.rows.map(memberRow).join('')}</ul>`,
          )
          .join('')
      : `<p class="lede">${needle ? 'Nobody matches that search.' : 'No one is in this club yet. Add someone below or share an invite link.'}</p>`
    return `<div class="panel people-members"><div class="panel-head"><h2>People (${data.total})</h2>
      <label class="people-filter"><span class="visually-hidden">Filter people</span><input class="text-input" type="search" data-filter maxlength="120" placeholder="Filter by name or email" value="${escape(state.filter)}" /></label></div>
      ${data.truncated ? `<p class="muted-line">Showing the first ${data.members.length} of ${data.total}.</p>` : ''}${body}</div>`
  }

  function addBlock(data) {
    const teamOptions = data.teams.map((t) => `<option value="${escape(t.id)}">${escape(t.displayName)}</option>`).join('')
    return `<div class="panel"><div class="panel-head"><h2>Add someone</h2></div>
      <p class="lede">They need an Anstoss account already. Use the email they signed up with.</p>
      <form class="plan-form" data-add-form>
        <label><span>Email</span><input class="text-input" name="email" type="email" required maxlength="254" autocomplete="off" /></label>
        <label><span>Role</span><select class="text-input" name="role"><option value="PLAYER">Player</option><option value="COACH">Coach</option><option value="PARENT">Parent</option></select></label>
        <label><span>Team (optional)</span><select class="text-input" name="teamId"><option value="">No team</option>${teamOptions}</select></label>
        <div><button class="pill pill--dark" type="submit">Add to club</button></div>
      </form></div>`
  }

  function linksBlock(data) {
    if (!data.inviteLinks.length) {
      return `<div class="panel"><div class="panel-head"><h2>Invite links</h2></div><p class="lede">No live invite link. A club admin creates one in the app under Invite people.</p></div>`
    }
    return `<div class="panel"><div class="panel-head"><h2>Invite links</h2></div><ul class="people-rows">${data.inviteLinks
      .slice(0, 8)
      .map(
        (l) => `<li class="people-row"><div class="people-who"><strong>${escape(l.team?.displayName || 'Whole club')} · ${escape(pretty(roleNames[l.role] || l.role))}</strong><span class="muted-line">${l.useCount}${l.maxUses ? ` of ${l.maxUses}` : ''} used · expires ${date(l.expiresAt)} · ${l.type === 'APPROVAL_REQUIRED' ? 'approval needed' : 'joins straight away'}</span></div>
        <div class="people-actions"><button class="pill" type="button" data-copy="${escape(l.url)}">Copy link</button></div></li>`,
      )
      .join('')}</ul>${data.inviteLinks.length > 8 ? `<p class="muted-line">Showing 8 of ${data.inviteLinks.length} live links.</p>` : ''}</div>`
  }

  function renderDetail(message) {
    const data = state.detail
    if (!data) return
    const active = document.activeElement
    const keepFilterFocus = active && active.matches && active.matches('[data-filter]')
    detail.innerHTML = `<div class="panel people-head"><div><h2>${escape(data.club.name)}</h2><p class="muted-line">${escape(data.club.city || 'No city')} · ${escape(data.club.slug)}</p></div></div>
      <p class="people-status" data-status role="status" aria-live="polite">${message ? escape(message) : ''}</p>
      ${checklist(data.club)}${requestsBlock(data)}${peopleBlock(data)}${addBlock(data)}${linksBlock(data)}`
    if (keepFilterFocus) {
      const input = detail.querySelector('[data-filter]')
      input.focus()
      input.setSelectionRange(input.value.length, input.value.length)
    }
  }

  function setStatus(text, isError) {
    const node = detail.querySelector('[data-status]')
    if (!node) return
    node.textContent = text
    node.classList.toggle('is-error', Boolean(isError))
  }

  // One action at a time: a second click while a request runs would act on stale rows.
  async function act(run, successMessage) {
    if (state.busy) return
    state.busy = true
    detail.classList.add('is-busy')
    try {
      await run()
      state.confirm = ''
      await refreshAfterAction(successMessage)
    } catch (error) {
      await refreshAfterAction()
      setStatus(error.message || String(error), true)
    } finally {
      state.busy = false
      detail.classList.remove('is-busy')
    }
  }

  async function refreshAfterAction(message) {
    await loadClubs()
    await loadDetail(message)
  }

  const base = () => `/admin/clubs/${encodeURIComponent(state.selected)}`
  const post = (path, body, method = 'POST') =>
    fetchAdmin(`${base()}${path}`, { method, body: body === undefined ? undefined : JSON.stringify(body) })

  detail.addEventListener('click', (event) => {
    const target = event.target.closest('button')
    if (!target || state.busy) return
    if (target.dataset.decide) {
      const decision = target.dataset.decide
      void act(
        () => post(`/join-requests/${encodeURIComponent(target.dataset.request)}/decision`, { decision, revision: Number(target.dataset.revision) }),
        decision === 'APPROVE' ? 'Approved. They are in the club.' : 'Declined.',
      )
    } else if (target.dataset.remove) {
      state.confirm = target.dataset.remove
      renderDetail()
    } else if ('removeNo' in target.dataset) {
      state.confirm = ''
      renderDetail()
    } else if (target.dataset.removeYes) {
      void act(() => post(`/members/${encodeURIComponent(target.dataset.removeYes)}`, undefined, 'DELETE'), 'Removed from the club.')
    } else if (target.dataset.copy) {
      const url = target.dataset.copy
      const done = () => setStatus('Invite link copied.')
      if (navigator.clipboard?.writeText) navigator.clipboard.writeText(url).then(done, () => setStatus(url))
      else setStatus(url)
    }
  })

  detail.addEventListener('change', (event) => {
    const select = event.target.closest('[data-role-for]')
    if (!select || state.busy) return
    const userId = select.dataset.roleFor
    const member = state.detail?.members.find((m) => m.userId === userId)
    const role = select.value
    if (!member || member.role === role) return
    void act(() => post(`/members/${encodeURIComponent(userId)}/role`, { role }), `${member.name || member.email || 'Member'} is now ${roleNames[role].toLowerCase()}.`)
  })

  detail.addEventListener('input', (event) => {
    if (!event.target.matches('[data-filter]')) return
    state.filter = event.target.value
    const block = detail.querySelector('.people-members')
    if (!block || !state.detail) return
    const list = document.createElement('div')
    list.innerHTML = peopleBlock(state.detail)
    block.querySelectorAll('.people-group, .people-rows, .lede').forEach((node) => node.remove())
    list.querySelectorAll('.people-group, .people-rows, .lede').forEach((node) => block.appendChild(node))
  })

  detail.addEventListener('submit', (event) => {
    const form = event.target.closest('[data-add-form]')
    if (!form) return
    event.preventDefault()
    if (state.busy) return
    const data = new FormData(form)
    const body = { email: String(data.get('email') || '').trim(), role: String(data.get('role') || 'PLAYER') }
    const teamId = String(data.get('teamId') || '')
    if (teamId) body.teamId = teamId
    void act(() => post('/members', body), `Added ${body.email}.`)
  })

  clubList.addEventListener('click', (event) => {
    const button = event.target.closest('[data-club]')
    if (!button || state.busy) return
    state.detail = null
    void openClub(button.dataset.club)
  })

  search.addEventListener('input', () => {
    clearTimeout(searchTimer)
    searchTimer = setTimeout(() => {
      state.search = search.value.trim()
      void loadClubs()
    }, 250)
  })

  return {
    async loadRoute() {
      const query = location.hash.split('?')[1] || ''
      const wanted = new URLSearchParams(query).get('clubId') || ''
      await loadClubs()
      if (wanted && wanted !== state.selected) {
        state.detail = null
        await openClub(wanted)
      } else if (state.selected) {
        await loadDetail()
      } else {
        await loadDetail()
      }
    },
  }
}
