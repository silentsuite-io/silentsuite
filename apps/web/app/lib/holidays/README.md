# Public holidays, 2026–2028

The web build runs `node scripts/build-holidays.mjs` from apps/web. The input in `scripts/holiday-dates.txt` pins calendar facts, including one-off and substitute dates, with no external library or network input. Regenerate and commit the JSON when the source changes so direct static builds and tests have the same tables. Each country is a separate asynchronous import. Standard offline app caching can store the chunks before use. Only the chosen calendar is evaluated.

The scope is named full-day public holidays in the listed jurisdictions. Exclude municipal, part-day, optional, school and bank-employee-only closures. State calendars in the US and bank holidays in the UK use officially observed dates. Dates outside the three years are deliberately empty. Check new proclamations before extending the window. For calendars governed by standing rules, movable dates use the Gregorian Easter dates (5 April 2026, 28 March 2027, 16 April 2028). Greece uses Orthodox Easter. The last year shown is the last complete year in this app. Later dates may already be available from the issuing authority.

## Sources

- Germany, all 16 states. [Deutsche Bundesbank annual lists](https://www.bundesbank.de/en/tasks/payment-systems/target/public-holidays-in-germany-2027-764518) and [Brandenburg holiday law](https://bravors.brandenburg.de/gesetze/ftg_2015). Includes Easter and Pentecost Sundays in Brandenburg. Assumption applies across Saarland, only locally in Bavaria. Corpus Christi is local in Saxony and Thuringia. Exclude bank-only closures.
- Austria, 13 statutory days under [Arbeitsruhegesetz §7](https://www.ris.bka.gv.at/GeltendeFassung.wxe?Abfrage=Bundesnormen&Gesetzesnummer=10008541). Provincial patron days are not general public holidays.
- Italy, [national holidays](https://presidenza.governo.it/ufficio_cerimoniale/cerimoniale/giornate.html) including St Francis from 2026 under [Law 151/2025](https://www.gazzettaufficiale.it/eli/id/2025/10/10/25G00153/sg). Exclude local patron days.
- France, [Service Public](https://www.service-public.gouv.fr/particuliers/vosdroits/F24496). Metropolitan France only. Alsace-Moselle adds 26 December. Good Friday applies only in qualifying communes.
- UK, all three [GOV.UK bank holiday calendars](https://www.gov.uk/bank-holidays.json), including the special Scottish holiday on 15 June 2026. Contains public sector information licensed under the [Open Government Licence v3.0](https://www.nationalarchives.gov.uk/doc/open-government-licence/version/3/).

### Spain

The official labour calendars for [2026](https://www.boe.es/buscar/doc.php?id=BOE-A-2025-21667) and [2027](https://www.boe.es/eli/es/res/2026/10/08/%281%29) cover all 17 autonomous communities plus Ceuta and Melilla. The two footnotes specify island holidays in the Canaries and Aran’s substitution in Catalonia. Each choice includes 12 dates per year. No 2028 calendar is included.

### Other national calendars and New Zealand

- [Belgium](https://employment.belgium.be/en/themes/international/posting/working-conditions-be-respected-case-posting-belgium/public-holidays) 2026–2028.
- [Czechia](https://e-sbirka.gov.cz/eli/cz/sb/2000/245/2026-05-13) 2026–2028.
- [Denmark](https://um.dk/graekenland/en/about-denmark/public-holidays-in-denmark) 2026–2028.
- [Finland](https://www.finlex.fi/fi/lainsaadanto/2023/652) 2026–2028. See also [InfoFinland](https://infofinland.fi/en/information-about-finland/finnish-holidays).
- [Greece, compulsory holidays](https://www.hli.gov.gr/en/faqs-en/) 2026. May Day in 2027 coincides with Orthodox Holy Saturday. Await the transfer decision.
- [Hungary](https://njt.jog.gov.hu/jogszabaly/2026-72-00-00.0) 2026–2028.
- [Ireland](https://www.workplacerelations.ie/what_you_should_know/public-holidays/) 2026–2028.
- [Netherlands](https://www.government.nl/themes/education/school-holidays/question-and-answer/work/public-holidays-in-the-netherlands) 2026–2028.
- [Norway](https://www.regjeringen.no/no/dokumenter/nou-2017-17/id2581906/?ch=5) 2026–2028.
- [Poland](https://api.sejm.gov.pl/eli/acts/DU/2025/296/text.pdf#page=2) 2026–2028.
- [Portugal](https://diariodarepublica.pt/dr/legislacao-consolidada/lei/2009-34546475-46746675) 2026–2028.
- [Sweden](https://www.riksdagen.se/sv/dokument-och-lagar/dokument/svensk-forfattningssamling/lag-1989253-om-allmanna-helgdagar_sfs-1989-253/) 2026–2028.
- [Japan, Cabinet Office published dates including substitute holidays](https://www8.cao.go.jp/chosei/shukujitsu/gaiyou.html) 2026–2027.
- [New Zealand, observed weekdays and regional anniversaries](https://www.employment.govt.nz/leave-and-holidays/public-holidays/public-holidays-and-anniversary-dates) 2026–2027.

### Canada

All ten provinces and three territories cover 2026–2028. The calendar follows provincial and territorial employment standards. It uses recurring rules where published tables end earlier. It leaves out optional holidays, federal and sector-specific schedules, retail closing days and employer-specific days off in lieu.

In Quebec, employers choose either Good Friday or Easter Monday. Both dates appear as alternatives. In Newfoundland and Labrador, Memorial Day and Canada Day share one entry on 1 July.

- [Alberta](https://www.alberta.ca/alberta-general-holidays)
- [British Columbia](https://www2.gov.bc.ca/gov/content/employment-business/employment-standards-advice/employment-standards/statutory-holidays)
- [Manitoba](https://www.gov.mb.ca/labour/standards/doc%2Cgen-holidays-after-april-30-07%2Cfactsheet.html)
- [New Brunswick](https://www.gnb.ca/en/topic/jobs-workplaces/labour-market-workforce/employment-standards/holiday-vacation.html)
- [Newfoundland and Labrador](https://www.gov.nl.ca/gs/files/Your-Rights-At-Work.pdf#page=7)
- [Nova Scotia](https://novascotia.ca/lae/employmentrights/SummaryofHolidays.asp)
- [Northwest Territories](https://www.ece.gov.nt.ca/en/services/employment-standards/frequently-asked-questions)
- [Nunavut](https://www.gov.nu.ca/en/employment-training-and-career-development/labour-and-employment-standards-nunavut)
- [Ontario](https://www.ontario.ca/document/your-guide-employment-standards-act-0/public-holidays)
- [Prince Edward Island](https://www.princeedwardisland.ca/en/information/workforce-and-advanced-learning/paid-holidays)
- [Quebec](https://www.cnesst.gouv.qc.ca/en/working-conditions/leave/statutory-holidays/statutory-holidays)
- [Saskatchewan](https://www.saskatchewan.ca/business/employment-standards/public-statutory-holidays/list-of-saskatchewan-public-holidays)
- [Yukon](https://yukon.ca/doing-business/employer-responsibilities/find-yukon-statutory-holiday)

### Australia

Full-day public holidays include additional and substitute dates. Local shows, bank-only closures, public service holidays and part-day holidays are excluded. Some areas observe Melbourne Cup Day or the King’s Birthday in Western Australia on a different date.

- [Australian Capital Territory](https://www.act.gov.au/living-in-the-act/public-holidays-school-terms-and-daylight-saving) 2026–2028.
- [New South Wales](https://www.nsw.gov.au/about-nsw/public-holidays) 2026–2028. The [Public Holidays Act 2010](https://legislation.nsw.gov.au/view/whole/html/inforce/current/act-2010-115) sets the 2028 dates.
- [Northern Territory](https://nt.gov.au/nt-public-holidays) 2026–2028.
- [Queensland](https://www.qld.gov.au/recreation/travel/holidays/public) 2026–2028.
- [South Australia](https://www.safework.sa.gov.au/resources/public-holidays) 2026–2028.
- [Tasmania](https://worksafe.tas.gov.au/topics/laws-and-compliance/public-holidays) 2026–2028. Under [section 4 of the Statutory Holidays Act 2000](https://www.legislation.tas.gov.au/view/whole/html/inforce/current/act-2000-096), Easter Sunday counts from 2027 and the 2028 New Year holiday falls on 3 January.
- [Victoria](https://business.vic.gov.au/business-information/public-holidays/victorian-public-holidays-2026) 2026 only. The [2027 AFL Grand Final holiday](https://business.vic.gov.au/business-information/public-holidays/victorian-public-holidays-2027) has no confirmed date yet.
- [Western Australia](https://www.wa.gov.au/service/employment/workplace-arrangements/public-holidays-western-australia) 2026–2027. The 2028 Show Day date still needs a proclamation.

### Switzerland (CH), 2026–2028

All 26 cantons include Swiss National Day on 1 August. For other dates we use the full days each canton treats as Sundays under article 20a of the Labour Act. [SECO’s tables and exceptions](https://www.seco.admin.ch/dam/de/sd-web/x5LtHPJdNis5/Anhang-Feiertage-Schweiz-Auszug-ArG-ArGV1-5-SECO-SB-2024-DE.pdf#page=1) give the rules by canton. Cantons may also recognise other days for schools, shops or public offices.

Only dates that apply across the whole canton appear. Aargau, Fribourg and Solothurn each have five such days including 1 August. Local calendars vary by district or municipality. Solothurn’s 1 May holiday starts at noon, so it falls outside this list.

Both Appenzell cantons observe 26 December only in 2027 during this period. In Neuchâtel neither 2 January nor 26 December falls on a Monday in these years. Zürich excludes Berchtold’s Day. [Glarus lists the Näfelser Fahrt](https://www.gl.ch/verwaltung/staatskanzlei/oeffentliche-feiertage.html/1335) on 9 April 2026, 1 April 2027 and 6 April 2028.

| Canton | Official source |
| --- | --- |
| AG · Aargau | [SECO](https://www.seco.admin.ch/dam/de/sd-web/x5LtHPJdNis5/Anhang-Feiertage-Schweiz-Auszug-ArG-ArGV1-5-SECO-SB-2024-DE.pdf#page=4) |
| AI · Appenzell Innerrhoden | [SECO](https://www.seco.admin.ch/dam/de/sd-web/x5LtHPJdNis5/Anhang-Feiertage-Schweiz-Auszug-ArG-ArGV1-5-SECO-SB-2024-DE.pdf#page=4) |
| AR · Appenzell Ausserrhoden | [SECO](https://www.seco.admin.ch/dam/de/sd-web/x5LtHPJdNis5/Anhang-Feiertage-Schweiz-Auszug-ArG-ArGV1-5-SECO-SB-2024-DE.pdf#page=5) |
| BE · Bern | [SECO](https://www.seco.admin.ch/dam/de/sd-web/x5LtHPJdNis5/Anhang-Feiertage-Schweiz-Auszug-ArG-ArGV1-5-SECO-SB-2024-DE.pdf#page=2) |
| BL · Basel-Landschaft | [Basel-Landschaft](https://www.baselland.ch/politik-und-behorden/direktionen/volkswirtschafts-und-gesundheitsdirektion/kiga/alles-rund-ums-thema-arbeit/arbeitnehmerschutz/ruhetagsgesetz) |
| BS · Basel-Stadt | [Basel-Stadt](https://www.bs.ch/ls/node/13669) |
| FR · Fribourg | [Fribourg](https://www.fr.ch/sites/default/files/2023-09/jours-feries-2026.pdf?v=1695288200#page=1) |
| GE · Genève | [Genève](https://www.ge.ch/vacances-scolaires-jours-feries/jours-feries-officiels) |
| GL · Glarus | [Glarus](https://www.gl.ch/verwaltung/volkswirtschaft-und-inneres/wirtschaft-und-arbeit/arbeit/arbeitsinspektorat/feiertagstagsregelung-sonntagsverkaeufe.html/999) |
| GR · Graubünden | [Graubünden](https://hallo.gr.ch/de/leben_in_gr/feiertage/Seiten/default.aspx?isdlg=1) |
| JU · Jura | [Jura](https://rsju.jura.ch/fr/viewdocument.html?download=1&id=38948&idn=20225#page=1) |
| LU · Luzern | [Luzern](https://gruezi.lu.ch/gut_zu_wissen/oeffnungszeiten_feiertage) |
| NE · Neuchâtel | [Neuchâtel](https://www.ne.ch/themes/economie-et-emploi/jours-feries-officiels) |
| NW · Nidwalden | [Nidwalden](https://gesetze.nw.ch/api/de/versions/668/pdf_file#page=1) |
| OW · Obwalden | [Obwalden](https://www.ow.ch/_doc/6325#page=1) |
| SG · St. Gallen | [St. Gallen](https://www.gesetzessammlung.sg.ch/api/de/change_documents/file_dictionaries/746/pdf_file#page=1) |
| SH · Schaffhausen | [Schaffhausen](https://rechtsbuch.sh.ch/api/de/versions/1886/pdf_file#page=1) |
| SO · Solothurn | [Solothurn](https://so.ch/verwaltung/volkswirtschaftsdepartement/amt-fuer-wirtschaft-und-arbeit/arbeitsbedingungen/arbeitsinspektorat/feiertage/) |
| SZ · Schwyz | [Schwyz](https://www.sz.ch/public/upload/assets/28055/545_110.pdf?fp=1#page=1) |
| TG · Thurgau | [Thurgau](https://www.rechtsbuch.tg.ch/api/de/change_documents/file_dictionaries/80/pdf_file#page=1) |
| TI · Ticino | [Ticino](https://m3.ti.ch/CAN/RLeggi/public/index.php/raccolta-leggi/pdfatto/atto/569#page=1) |
| UR · Uri | [Uri](https://www.ur.ch/_docn/404812/%C3%9Cbersicht_Feiertage_Kanton_Uri_gem._ArG_und_LSG.pdf#page=1) |
| VD · Vaud | [2026](https://www.vd.ch/formation/jours-feries-et-vacances-scolaires/jours-feries-et-vacances-scolaires-2026), [2027](https://www.vd.ch/formation/jours-feries-et-vacances-scolaires/jours-feries-et-vacances-scolaires-2027), [2028](https://www.vd.ch/formation/jours-feries-et-vacances-scolaires/jours-feries-et-vacances-scolaires-2028) |
| VS · Valais | [Valais](https://lex.vs.ch/api/fr/versions/2103/pdf_file#page=4) |
| ZG · Zug | [Zug](https://cdn.zg.ch/dam/jcr%3Ad241f3f6-4c0c-4bb2-9096-b53dd371501c/Feiertage_2026_2027_Kt-ZG_Daten.pdf#page=1) |
| ZH · Zürich | [Zürich](https://www.zh.ch/de/wirtschaft-arbeit/arbeitsbedingungen/arbeitsssicherheit-gesundheitsschutz/arbeits-ruhezeiten/feiertage.html) |

### United States

State holiday calendars for a standard weekday schedule, including DC. Dates follow official observance where specified. A holiday on a Saturday can remain on the weekend when no substitute is designated. Local, half-day, floating, optional and partial-staffing days are excluded. State public holidays can differ from federal offices, school or private employer closures. Coverage ends with the last complete schedule checked.

| State | Years | Official sources |
|---|---|---|
| Alabama | 2026–2027 | [Source 1](https://personnel.alabama.gov/state-holidays/) |
| Alaska | 2026–2027 | [Source 1](https://doa.alaska.gov/calendar/) · [Source 2](https://doa.alaska.gov/dof/payroll/resource/calendar2027-holiday.pdf#page=1) |
| Arizona | 2026–2027 | [Source 1](https://hr.az.gov/2026-holiday-calendar) · [Source 2](https://hr.az.gov/2027-holiday-calendar) |
| Arkansas | 2026 | [Source 1](https://www.sos.arkansas.gov/uploads/holidays_2026.pdf#page=1) |
| California | 2026–2028 | [Source 1](https://www.sos.ca.gov/state-holidays) · [Source 2](https://www.calhr.ca.gov/about-calhr/divisions-programs/personnel-management/leave-benefits/state-holidays/) |
| Colorado | 2026 | [Source 1](https://dhr.colorado.gov/sites/dhr/files/documents/Calendar%20Year%202026%20Holiday%20Schedule_0.pdf#page=1) |
| Connecticut | 2026–2027 | [Source 1](https://portal.ct.gov/das/services-for-state-employees/holidays) · [Source 2](https://portal.ct.gov/das/-/media/das/statewide-hr/a---z-listing-task-pdfs/holidays---state-employee-observance-of-holidays---2027.pdf?rev=ee236f575c454ee1859e71e2d20b3423#page=1) |
| Delaware | 2026–2027 | [Source 1](https://dhr.delaware.gov/holidays/2026.shtml) · [Source 2](https://dhr.delaware.gov/holidays/2027.shtml) |
| District of Columbia | 2026–2027 | [Source 1](https://dchr.dc.gov/page/holiday-schedules) · [Source 2](https://edpm.dc.gov/issuances/legal-public-holidays/) |
| Florida | 2026–2028 | [Source 1](https://dos.fl.gov/library-archives/research/plan-your-visit/holiday/) · [Source 2](https://www.flsenate.gov/Laws/Statutes/2026/110.117) |
| Georgia | 2026–2027 | [Source 1](https://ost.georgia.gov/document/document/2026-state-holidays-mem/download#page=1) · [Source 2](https://shbp.georgia.gov/document/document/2027-state-holidays-memopdf/download#page=1) |
| Idaho | 2026–2028 | [Source 1](https://sto.idaho.gov/About/State-Holidays) · [Source 2](https://legislature.idaho.gov/statutesrules/idstat/title73/t73ch1/sect73-108/) · [Source 3](https://gov.idaho.gov/pressrelease/idaho-observes-juneteenth-as-new-legal-public-holiday/) |
| Illinois | 2026–2027 | [Source 1](https://cms.illinois.gov/content/dam/soi/en/web/cms/personnel/employeeresources/documents/state-holidays.pdf#page=1) · [Source 2](https://cms.illinois.gov/personnel/employeeresources/stateholidays) |
| Indiana | 2026–2027 | [Source 1](https://www.in.gov/spd/benefits/state-holidays/) · [Source 2](https://www.in.gov/spd/benefits/files/2027%20Holidays%20Memorandum.pdf#page=1) |
| Iowa | 2026–2027 | [Source 1](https://das.iowa.gov/state-employees/state-accounting/centralized-payroll/state-holidays) |
| Kansas | 2026–2027 | [Source 1](https://admin.ks.gov/offices/personnel-services/agency-information/holidays-for-state-of-kansas-executive-branch-employees/holidays-for-2026) · [Source 2](https://admin.ks.gov/offices/personnel-services/agency-information/holidays-for-state-of-kansas-executive-branch-employees/holidays-for-2027) |
| Kentucky | 2026–2027 | [Source 1](https://personnel.ky.gov/holidays-and-leave) |
| Louisiana | 2026 | [Source 1](https://www.doa.louisiana.gov/doa/hr/state-holiday-calendar/) |
| Maine | 2026–2028 | [Source 1](https://www.maine.gov/bhr/state-employees/holiday-schedule) · [Source 2](https://www.maine.gov/bhr/state-hr-professionals/rules-policies/policy-practices-manual/Holidays) |
| Maryland | 2026–2027 | [Source 1](https://dbm.maryland.gov/employees/pages/stateholidays2026.aspx) · [Source 2](https://dbm.maryland.gov/employees/Pages/StateHolidays2027-a.aspx) |
| Massachusetts | 2026–2027 | [Source 1](https://malegislature.gov/Laws/GeneralLaws/Parti/Titlei/Chapter4/Section7) · [Source 2](https://www.mass.gov/info-details/trial-court-legal-holidays) |
| Michigan | 2026–2027 | [Source 1](https://www.michigan.gov/som/government/state-holidays) |
| Minnesota | 2026–2028 | [Source 1](https://www.revisor.mn.gov/statutes/2026/cite/645.44) |
| Mississippi | 2026 | [Source 1](https://www.sos.ms.gov/communications-publications/state-holidays) · [Source 2](https://www.its.ms.gov/sites/default/files/state-government-telephone-directory.pdf#page=8) · [Source 3](https://www.sos.ms.gov/content/documents/ed_pubs/holidays/July42026.pdf#page=1) |
| Missouri | 2026–2027 | [Source 1](https://oa.mo.gov/commissioner/state-holidays%20) |
| Montana | 2026–2028 | [Source 1](https://eld.mt.gov/_docs/shrd/Policies/Holiday_Policy.pdf#page=1) · [Source 2](https://hr.mt.gov/_docs/shrd/Policies/Holiday_Policy.pdf#page=2) |
| Nebraska | 2026–2028 | [Source 1](https://das.nebraska.gov/personnel/holiday.html) |
| Nevada | 2026–2028 | [Source 1](https://www.fid.nv.gov/resources/bank-holidays/) · [Source 2](https://www.leg.state.nv.us/division/legal/lawlibrary/nrs/NRS-236.html) |
| New Hampshire | 2026–2027 | [Source 1](https://gc.nh.gov/rsa/html/XXV/288/288-mrg.htm) |
| New Jersey | 2026–2027 | [Source 1](https://nj.gov/nj/about/facts/holidays.shtml) |
| New Mexico | 2026–2027 | [Source 1](https://www.spo.state.nm.us/2025/12/12/general-memorandum-2025-015/) · [Source 2](https://www.spo.state.nm.us/2026/11/04/general-memorandum-2026-007/) |
| New York | 2026–2027 | [Source 1](https://www.cs.ny.gov/attendance_leave/2026_legal_holidays.cfm) · [Source 2](https://alis.dot.ny.gov/attendance_leave/2027_legal_holidays.cfm) |
| North Carolina | 2026–2028 | [Source 1](https://oshr.nc.gov/state-employee-resources/benefits/leave/holidays) |
| North Dakota | 2026–2028 | [Source 1](https://www.sos.nd.gov/state-office-holiday-closings) · [Source 2](https://ndlegis.gov/cencode/t01c03.pdf#page=1) |
| Ohio | 2026–2028 | [Source 1](https://codes.ohio.gov/ohio-revised-code/section-1.14) · [Source 2](https://codes.ohio.gov/ohio-revised-code/section-section-124.19) |
| Oklahoma | 2026–2027 | [Source 1](https://oklahoma.gov/omes/divisions/human-capital-management/employee-benefits/leave-holidays/holidays.html) |
| Oregon | 2026–2027 | [Source 1](https://www.oregon.gov/das/HR/Documents/2026%20Holiday%20Memo.pdf#page=1) · [Source 2](https://www.oregon.gov/das/HR/Documents/2027-holiday-memo.pdf#page=1) |
| Pennsylvania | 2026–2027 | [Source 1](https://www.pa.gov/content/dam/copapwp-pagov/en/oa/documents/policies/ac/25-13.pdf#page=1) · [Source 2](https://www.pa.gov/content/dam/copapwp-pagov/en/oa/documents/policies/ac/26-14.pdf#page=1) |
| Rhode Island | 2026–2027 | [Source 1](https://www.sos.ri.gov/divisions/civics-and-education/facts-and-figures/ri-state-holidays) · [Source 2](https://controller.admin.ri.gov/sites/g/files/xkgbur621/files/2026-11/2026%20Pay%20Date%20%26%20Holiday%20Calendar.pdf#page=1) |
| South Carolina | 2026–2027 | [Source 1](https://www.admin.sc.gov/services/state-human-resources/benefits-and-leave/holiday-leave) |
| South Dakota | 2026–2028 | [Source 1](https://dlr.sd.gov/holiday_closures.aspx) · [Source 2](https://www.sd.gov/sys_attachment.do?sys_id=b2acc6511b3ae610df4edb1de54bcb16#page=22) |
| Tennessee | 2026–2027 | [Source 1](https://comptroller.extglb.tn.gov/about-tn/state-holidays.html) · [Source 2](https://comptroller.tn.gov/events.global.1.html) · [Source 3](https://www.comptroller.tn.gov/events.global.2.html) |
| Texas | 2026–2028 | [Source 1](https://comptroller.texas.gov/about/holidays-fy26.php) · [Source 2](https://comptroller.texas.gov/about/holidays.php) · [Source 3](https://statutes.capitol.texas.gov/GetStatute.aspx?Code=GV&Value=662.003) |
| Utah | 2026–2028 | [Source 1](https://le.utah.gov/xcode/Title63G/Chapter1/C63G-1-S301_2026050620260506.pdf#page=1) · [Source 2](https://dld.utah.gov/office-closures/) · [Source 3](https://le.utah.gov/xcode/Title63G/C63G_1800010118000101.pdf#page=2) |
| Vermont | 2026–2027 | [Source 1](https://humanresources.vermont.gov/benefits-wellness/holiday-schedule) |
| Virginia | 2026–2027 | [Source 1](https://www.dhrm.virginia.gov/docs/default-source/default-document-library/2026-pay-and-holiday-calendar.pdf#page=1) · [Source 2](https://law.lis.virginia.gov/vacode/title2.2/chapter33/section2.2-3300/) |
| West Virginia | 2026 | [Source 1](https://code.wvlegislature.gov/2-2-1/) · [Source 2](https://sos.wv.gov/elections/voter-information/elections-frequently-asked-questions-faqs) · [Source 3](https://governor.wv.gov/article/governor-morrisey-grants-state-employees-full-days-christmas-eve-and-new-years-eve) |
| Wisconsin | 2026–2027 | [Source 1](https://dpm.wi.gov/Pages/How_Do_I/seeStateHolidays.aspx?mod=article_inline) · [Source 2](https://dma.wi.gov/payroll-calendar/) |
| Wyoming | 2026–2028 | [Source 1](https://wyoleg.gov/statutes/compress/Title08.pdf#page=17) · [Source 2](https://ai.wyo.gov/about-us/state-holidays-and-office-closures) |
| Hawaiʻi | 2026–2028 | [2026–27](https://dhrd.hawaii.gov/wp-content/uploads/2026/06/State-Holidays-2026-2027.pdf) · [2027–28](https://dhrd.hawaii.gov/wp-content/uploads/2026/01/State-Holidays-2027-2028-1.pdf) |
| Washington | 2026–2028 | [State law](https://app.leg.wa.gov/RCW/default.aspx?cite=1.16.050) |

Arkansas, Colorado, Louisiana, Mississippi and West Virginia stop in 2026. No complete later schedule was verified for those states, including holiday collisions or proclamation-dependent days. The calendar deliberately does not extrapolate those decisions. Utah observes Juneteenth on 15 June in 2026, then uses the new weekend rule from 2027. Rhode Island state employees observe Independence Day on 6 July in 2026. West Virginia extended 24 and 31 December 2026 to full days.
