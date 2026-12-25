// Lets your phone assistant read your calendar and contacts. It cannot change anything:
// the permissions in appsscript.json are read-only. Only requests with this key get an answer.
const KEY = '{{GOOGLE_KEY}}';

function doPost(e) {
  let answer;
  try {
    const request = JSON.parse(e.postData.contents);
    if (request.key !== KEY) answer = { error: 'wrong key' };
    else if (request.action === 'contacts') answer = { contacts: readContacts() };
    else if (request.action === 'calendar') answer = { events: readCalendar(request) };
    else answer = { error: 'unknown action' };
  } catch (error) {
    answer = { error: String(error) };
  }
  return ContentService.createTextOutput(JSON.stringify(answer)).setMimeType(ContentService.MimeType.JSON);
}

function readCalendar({ from, until, timeZone }) {
  const start = Utilities.parseDate(from, timeZone, 'yyyy-MM-dd');
  const end = Utilities.parseDate(until, timeZone, 'yyyy-MM-dd');
  const show = (date) => Utilities.formatDate(date, timeZone, 'yyyy-MM-dd HH:mm');
  const day = (date) => Utilities.formatDate(date, Session.getScriptTimeZone(), 'yyyy-MM-dd');
  return CalendarApp.getAllCalendars()
    .filter((calendar) => calendar.isSelected() && !calendar.isHidden())
    .flatMap((calendar) => calendar.getEvents(start, end))
    .filter((event) => event.getMyStatus() !== CalendarApp.GuestStatus.NO)
    .map((event) => {
      const allDay = event.isAllDayEvent();
      return {
        title: event.getTitle(),
        allDay,
        start: allDay ? day(event.getAllDayStartDate()) : show(event.getStartTime()),
        // Google stores the day after the last one as the end of an all-day event.
        end: allDay ? day(new Date(event.getAllDayEndDate().getTime() - 12 * 3600 * 1000)) : show(event.getEndTime()),
        location: event.getLocation() || undefined,
      };
    })
    .sort((a, b) => (a.start < b.start ? -1 : 1));
}

function readContacts() {
  const contacts = [];
  let pageToken;
  do {
    const page = People.People.Connections.list('people/me', { personFields: 'names,phoneNumbers', pageSize: 1000, pageToken });
    for (const person of page.connections || []) {
      const name = person.names && person.names[0];
      const numbers = (person.phoneNumbers || []).map((phone) => phone.canonicalForm || phone.value.replace(/[^\d+]/g, ''));
      if (name && name.displayName && numbers.length) contacts.push({ name: name.displayName, first: name.givenName || name.displayName, numbers });
    }
    pageToken = page.nextPageToken;
  } while (pageToken);
  return contacts;
}
