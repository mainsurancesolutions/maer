let globalMaxW = 45
let globalMinW = 22

//Anonymous usage counter. Sends only the event NAME (counts only — no identifiers,
//cookies, or content). Fails silently and never blocks the UI; keepalive lets the
//request survive page unload.
function trackEvent(name){
	try {
		fetch('/api/event', {
			method: 'POST',
			headers: {'Content-Type': 'application/json'},
			body: JSON.stringify({name}),
			keepalive: true
		}).catch(() => {})
	} catch(e) { /* never let tracking break anything */ }
}

//Position of the window relative to the screen as a whole
let position = [0, 0]

//Console block div
let consoleBlock = document.getElementById('sidebar')

//The entire block divs for each doc
let docBlocks = document.getElementsByClassName('doc-block')

//The documents themselves, populated with input
let docs = [null, null]

//Template for a new doc block, inserted by docsFull() when adding versions.
//A function so ${docs.length} is evaluated at insertion time for correct version numbering.
function docBlockTemplate(){
  return `
  <div class="doc-block">
    <input hidden type="file" accept=".docx" onchange="fileAdded()"/>
    <div class="upload-card">
      <div class="upload-icon">📄</div>
      <p class="upload-label">Drop file ${docs.length} here</p>
      <button class="file-button nav-btn">Upload File</button>
      <input class="doc-title" onClick="this.select()" value=""
        onchange="nameChange()" placeholder="Version name...">
    </div>
    <p class="upload-text"></p>
    <button class="hide-button" style="display:none">✕ Hide</button>
    <p class="doc"></p>
  </div>
  <div class="expand" style="display:none"></div>`
}

/*
Array detailing which docs are shown. Used to know when re-comparing docs would change the results
Basically, when you compare, lastShown[] will show which docs were revealed last time you compared
currentlyShown[] is updated whenever a new doc is added or hidden. So if they differ, we know re-comparing would change things
The index for a given doc will be true if it was shown, false if it was hidden
*/
let lastShown = []
let currentlyShown = []

//The empty <p> tags where the documents will be rendered
let docSlots = document.getElementsByClassName('doc')

//Title slots for each doc
let docTitleSlots = document.getElementsByClassName('doc-title')

//"Upload a file" text
let uploadTextSlots = document.getElementsByClassName('upload-text')

let docNicknames = [null, null]

let allDefinitions = []
let hoverTimer

//Buttons on each doc to hide the text from it
let hideButtons = document.getElementsByClassName('hide-button')

//We don't want any event to fire upon ending a drag
document.addEventListener('dragover', (event) =>{
	event.preventDefault();
	return false;
}, false);

//Dragging and dropping a .docx file onto the page
document.addEventListener('drop', (event) => {
  event.preventDefault()
  if(event.dataTransfer.files.length > 1){
    alert("You must upload 1 file at a time")
    return false
  }
  if(event.dataTransfer.files.length < 1)
    return false

  let inputFile = event.dataTransfer.files[0]
  if(!inputFile){
    alert("No file detected")
    return false
  }

  // Check if it's a .maer session file
  if(event.dataTransfer.files[0].name
    .toLowerCase().endsWith('.maer')){
    loadSession(event.dataTransfer.files[0])
    return false
  }

  if(!inputFile.name.toLowerCase().endsWith('.docx')){
    alert("You must upload a .docx file")
    return false
  }

  let filename = inputFile.name.replace(/\.docx$/i, '')

  let whichDoc = docs.indexOf(null)
  if(whichDoc === -1){
    docsFull()
    whichDoc = docs.length - 1
  }

  docBlocks[docBlocks.length-1].style.display = "inline-flex"
  docNicknames[whichDoc] = filename
  docs[whichDoc] = inputFile
  //Hide the upload card and show the filename, matching fileAdded()'s behaviour
  //(previously the card stayed visible above the dropped doc)
  let dropBlock = docBlocks[whichDoc]
  let uploadCard = dropBlock.querySelector('.upload-card')
  // Don't hide the card - just update it to show uploaded state
  if(uploadCard) {
    uploadCard.classList.add('uploaded')
    let uploadBtn = uploadCard.querySelector('.file-button')
    if(uploadBtn) {
      uploadBtn.disabled = true
      uploadBtn.style.opacity = '0.4'
      uploadBtn.style.cursor = 'default'
      uploadBtn.innerText = '✓ Uploaded'
    }
    let label = uploadCard.querySelector('.upload-label')
    if(label) label.innerText = filename
    let titleInput = uploadCard.querySelector('.doc-title')
    if(titleInput) titleInput.style.display = 'none'
    let uploadTextEl = dropBlock.querySelector('.upload-text')
    if(uploadTextEl) uploadTextEl.style.display = 'none'
  }
  currentlyShown[whichDoc] = true
  updateCompareButton()
  //The set of loaded versions changed, so any prior AI analysis (and its clause
  //history) is stale — reset the panel to welcome (keeping it open/closed as-is).
  resetAiPanel()
  //If this drop filled a newly-added slot, the re-compare button is now showing
  if(document.getElementById('re-compare-button').style.display !== 'none'){
    showToast('Version added — click Re-Compare to update')
  }
  docsFull()
  return false
}, false)

//Close all pop-ups by clicking anywhere other than a button or the pop-up
document.addEventListener('click', () =>{
	if(event.target.tagName !== 'INPUT' && !event.target.classList.contains('popup')){
		//also account for the case in which the parent of what you clicked is the pop-up (ie text in the pop-up)
		if(event.target.parentElement){
			if(!event.target.parentElement.classList.contains('popup')){
				if(event.target.parentElement.parentElement){
					if(event.target.parentElement.parentElement.classList.contains('popup'))
						return
				}
				popups = document.getElementsByClassName('popup')
				for(let i = popups.length-1; i >= 0; i--){
					popups[i].parentElement.removeChild(popups[i])
				}
			}
		}
		else{
			popups = document.getElementsByClassName('popup')
			for(let i = popups.length-1; i >= 0; i--){
				popups[i].parentElement.removeChild(popups[i])
			}
		}
	}
})

//For resizing the document windows
const borderSize = 6
let mPos
let clickedDoc
let changingWidth = false
let firstResize = true

function rightExpand(e){
	if(firstResize){
		//Switch the panel from flex:1 to a fixed pixel width, otherwise flex:1
		//keeps overriding the width changes and the panel never actually resizes
		docBlocks[clickedDoc].style.flex = 'none'
		docBlocks[clickedDoc].style.width = docBlocks[clickedDoc].clientWidth + "px"
		firstResize = false
	}
	//A boolean value indicating that we are currently changing the width
	changingWidth = true
	//The difference between our current mouse position and our previous mouse position
	//Positive means we moved to the right, so expand
	const change = e.x - mPos
	mPos = e.x
	//Set the new width to be the old one + the change
	currWidth = (parseInt(getComputedStyle(docBlocks[clickedDoc], '').width) + change)
	globalMaxW = currWidth
	globalMinW = currWidth
	docBlocks[clickedDoc].style.flex = 'none'
	docBlocks[clickedDoc].style.width = currWidth + "px"
}

//Set all the doc widths to the same as the one you just changed
document.addEventListener("mouseup", () =>{
	document.removeEventListener("mousemove", rightExpand, false)
	if(changingWidth){
		changingWidth = false
		for(let i = 0; i < docBlocks.length; i++){
			//Don't resize hidden docs. Switch every visible panel from flex:1 to a
			//fixed pixel width so they all match the panel that was just resized.
			if(docBlocks[i].style.borderStyle !== "none"){
				docBlocks[i].style.flex = 'none'
				docBlocks[i].style.width = globalMaxW + "px"
			}
		}
	}
}, false)

//To add a new file after loading, simply un-hide the last one
//If there is no last one, add a new one
document.getElementById('add-button').addEventListener('click', () =>{
	try{
		//Use inline-flex (matching the .doc-block CSS) so a re-shown / added card
		//keeps the same column layout and width as the original two cards
		docBlocks[docBlocks.length-1].style.display= "inline-flex"
		let lastCard = docBlocks[docBlocks.length-1].querySelector('.upload-card')
		if(lastCard) lastCard.style.display = ''
		document.getElementsByClassName('file-button')[docBlocks.length-1].style.display= "inline-block"
	} catch{
		docsFull()
	}
	//Scroll the newly added/revealed panel into view (it may be off-screen right)
	setTimeout(() => {
		docBlocks[docBlocks.length-1].scrollIntoView({
			behavior: 'smooth',
			inline: 'end',
			block: 'nearest'
		})
	}, 50)
})

//Open a modal panel listing all definitions (browser replacement for the
//Electron definitions window)
document.getElementById('def-button').addEventListener('click', () => {
  let defModal = document.getElementById('def-modal')
  if(!defModal){
    defModal = document.createElement('div')
    defModal.id = 'def-modal'
    defModal.style.cssText = `
      position:fixed; top:0; right:0; width:35vw; height:100vh;
      background:white; border-left:2px solid #ccc;
      overflow-y:auto; z-index:1000; padding:20px;`
    let closeBtn = document.createElement('button')
    closeBtn.innerText = '✕ Close'
    //A clearly visible, full-width close button that sticks to the top of the
    //(scrollable) panel so it's always reachable
    closeBtn.style.cssText = `
      position: sticky;
      top: 0;
      margin-bottom: 15px;
      cursor: pointer;
      background: var(--navy);
      color: var(--gold);
      border: 1px solid var(--gold);
      padding: 8px 16px;
      border-radius: 4px;
      font-size: 13px;
      width: 100%;
      z-index: 10;`
    closeBtn.addEventListener('click', () => {
      defModal.remove()
      let ov = document.getElementById('def-modal-overlay')
      if(ov) ov.remove()
    })
    defModal.appendChild(closeBtn)
    let title = document.createElement('h3')
    title.innerText = 'Definitions'
    defModal.appendChild(title)
    for(let i = 0; i < allDefinitions.length; i++){
      for(let j = 0; j < allDefinitions[i].length; j++){
        let p = document.createElement('p')
        p.classList.add('definitionItem')
        p.innerText = '"' + allDefinitions[i][j][0] + '" ' + allDefinitions[i][j][1]
        defModal.appendChild(p)
      }
    }
    //Enable the hover-to-define popups inside the definitions panel too, by
    //delegating from the modal to whichever .definitionItem is under the cursor
    //(mirrors the per-docSlot hover wiring in setUpScrollFunction)
    let defHoverTimer
    defModal.addEventListener('mousemove', (mouseEvent) => {
      clearTimeout(defHoverTimer)
      defHoverTimer = setTimeout(() => {
        let hoveredElement = document.elementFromPoint(mouseEvent.clientX, mouseEvent.clientY)
        //Use closest() so hovering a child text node inside a .definitionItem still resolves it
        let defItem = hoveredElement ? hoveredElement.closest('.definitionItem') : null
        if(defItem){
          window.popupScript.wrapWords(defItem,
            [mouseEvent.clientX, mouseEvent.clientY], 0, document)
        }
      }, 1100)
    })
    defModal.addEventListener('mouseout', () => clearTimeout(defHoverTimer))
    //Semi-transparent overlay behind the modal; clicking it closes the panel.
    //(z-index 999 sits below the modal's inline z-index of 1000.)
    let overlay = document.createElement('div')
    overlay.id = 'def-modal-overlay'
    overlay.style.cssText = `
      position: fixed; top:0; left:0; right:0; bottom:0;
      background: rgba(0,0,0,0.3); z-index: 999;`
    overlay.addEventListener('click', () => {
      defModal.remove()
      overlay.remove()
    })
    document.body.appendChild(overlay)
    document.body.appendChild(defModal)
  } else {
    defModal.remove()
    let ov = document.getElementById('def-modal-overlay')
    if(ov) ov.remove()
  }
})

//The main render function. Runs for both comparison (singleMode=false) and
//single-document (singleMode=true) modes so both share the same layout, clickable
//clauses, TOC, definitions and AI wiring. The compare button calls it with false;
//the "Analyze Single Doc" button calls it with true.
//Read and render all non-hidden documents
async function runComparison(singleMode = false){
	//The mode is (re)set up front, before anything else, and any stale analysis is
	//cleared — so a single-draft result never lingers into comparison mode, and a
	//comparison result never lingers into single-doc mode. resetAiPanel() leaves the
	//panel's open/closed state exactly as the user left it.
	window.singleDocMode = singleMode
	resetAiPanel()
	let shownDocs = []
	let shownSlots = []
	//Find out which docs are hidden
	for(let i = 0; i < docs.length; i++){
		if(docSlots[i] && docSlots[i].style.display !== "none"){
			shownDocs.push(docs[i])
			shownSlots.push(docSlots[i])
		}
	}
	if(singleMode){
		//Single-document mode: find the one real version and render it with no diff
		let onlyDoc = null
		let onlySlot = null
		for(let i = 0; i < shownDocs.length; i++){
			if(shownDocs[i] !== null){
				onlyDoc = shownDocs[i]
				onlySlot = shownSlots[i]
				break
			}
		}
		if(onlyDoc === null){
			alert("Upload a document first")
			return false
		}
		if(await renderSingle(onlyDoc, onlySlot, document.getElementById('table-of-contents')) === false){
			alert("Upload failed. If you moved the document since last time you opened it, you'll have to start a new project.")
			return false
		}
	} else {
		//At LEAST 2 docs have to be filled
		if(shownDocs.filter(d => d !== null).length < 2){
			alert("You must compare at least 2 documents")
			return false
		}
		if(await render(shownDocs, shownSlots, document.getElementById('table-of-contents')) === false){
			alert("Upload failed. If you moved the documents since last time you opened them, you'll have to start a new project.")
		}
	}
	//(window.singleDocMode was set at the top of this function, before render)
	//Hide every empty/unused doc-block and any leftover upload card, so a
	//(re-)comparison never re-surfaces upload UI for already-populated documents.
	//(Previously only the single last slot was hidden, which let upload cards
	//reappear on re-compare.)
	for(let i = 0; i < docBlocks.length; i++){
		if(docs[i] === null || docs[i] === undefined){
			docBlocks[i].style.display = "none"
		} else {
			let card = docBlocks[i].querySelector('.upload-card')
			if(card) card.style.display = 'none'
		}
	}
	//Show the sidebar (table of contents)
	consoleBlock.style.display= "inline-block"
	document.getElementById('sidebar').style.display = 'flex'
	//Phase 2: reveal the AI Analysis toggle once a comparison is on screen
	document.getElementById('ai-toggle-btn').style.display = 'inline-block'
	//Restart is now the clickable logo (no button); guard the legacy reference.
	let _restartBtn = document.getElementById('restart-btn')
	if(_restartBtn) _restartBtn.style.display = 'inline-block'
	document.getElementById('save-session-btn').style.display = 'inline-block'
	//Hide the upload instructions so only the documents show
	let uploadInstructions = document.getElementById('upload-instructions')
	if(uploadInstructions) uploadInstructions.style.display = 'none'
	//Hide the upload-screen-only right column (Load Session + sample); the
	//.comparing CSS also collapses the two-column wrappers so #docs goes full width
	let uploadRight = document.getElementById('upload-right')
	if(uploadRight) uploadRight.style.display = 'none'
	//Switch the layout into side-by-side comparison mode
	document.getElementById('docs-area').classList.add('comparing')
	document.getElementById('upload-zone').style.flexDirection = 'row'
	document.getElementById('upload-zone').style.alignItems = 'flex-start'
	document.getElementById('upload-zone').style.justifyContent = 'flex-start'
	document.getElementById('upload-zone').style.padding = '0'
	document.getElementById('upload-zone').style.overflow = 'hidden'
	document.getElementById('upload-zone').style.height = '100%'
	//Show the hide/unhide button for every filled panel, and size the visible
	//doc-blocks. A collapsed panel (currentlyShown === false) must be LEFT as its
	//64px strip — re-compare previously reset it to flex:1, expanding it back to a
	//full-width empty panel and stranding the Unhide button.
	for(let i = 0; i < docBlocks.length; i++){
		if(docs[i]){
			if(hideButtons[i]) hideButtons[i].style.display = "inline-block"
			if(currentlyShown[i] !== false){
				docBlocks[i].style.height = '100%'
				docBlocks[i].style.flex = '1'
			}
		}
	}
	//Change doc titles
	for(let i = 0; i < docBlocks.length; i++){
		if(docs[i]){
			if(docTitleSlots[i]) {
				docTitleSlots[i].style.display = "inline-block"
				docTitleSlots[i].value = docNicknames[i] || ''
			}
			if(uploadTextSlots[i]) {
				uploadTextSlots[i].innerHTML = ""
			}
		}
	}
	//Add a sticky version header to each visible document panel
	for(let i = 0; i < docBlocks.length; i++){
		if(docs[i]){
			let existingHeader = docBlocks[i].querySelector('.doc-version-header')
			if(!existingHeader){
				let header = document.createElement('div')
				header.className = 'doc-version-header'
				//Title lives in its own span (not a bare text node) so the collapsed
				//64px strip can hide it via CSS while keeping the Unhide button reachable.
				let versionName = document.createElement('span')
				versionName.className = 'version-name'
				versionName.innerText = docNicknames[i] || 'Version ' + (i+1)
				header.appendChild(versionName)
				//(Printing is handled by the top-bar Print button / Ctrl+P, which uses
				//the @media print stylesheet to render all shown versions cleanly.)
				//Move the Hide button out of the scrolling doc-block and into the
				//sticky header so it stays visible no matter how far the panel scrolls.
				//The click listener is attached to the element itself (see the hide
				//loop below), so it survives this DOM move intact.
				let hideBtn = docBlocks[i].querySelector('.hide-button')
				if(hideBtn){
					hideBtn.style.position = 'relative'
					hideBtn.style.top = 'auto'
					hideBtn.style.right = 'auto'
					hideBtn.style.display = 'inline-block'
					header.appendChild(hideBtn)
				}
				docBlocks[i].insertBefore(header, docBlocks[i].querySelector('.doc'))
			}
		}
	}
	//Reveal add button
	document.getElementById('add-button').style.display= "inline-block"

	lastShown = currentlyShown.slice(0)
	updateCompareButton()
	//Implement the ability to click on a section and have all docs scroll to it
	setUpScrollFunction()
	//A document is now on screen — the Print button can be enabled.
	window.hasRendered = true
	updatePrintButton()
	//Anonymous usage count: a single-doc render vs a full comparison
	trackEvent(singleMode ? 'single_doc_load' : 'compare_run')
}

document.getElementById('compare-button')
	.addEventListener('click', () => runComparison(false))

//"Analyze Single Doc" — render one uploaded version with no comparison
document.getElementById('single-doc-btn')
	.addEventListener('click', () => runComparison(true))

async function setUpScrollFunction(){
	//Need to wait for the table of contents to be generated before setting this up
	function ensureListIsGenerated() {
	    return new Promise(function (resolve, reject) {
	        (function waitForListItems(){
	            if (document.getElementsByTagName('LI')[1] && docSlots[0].textContent !== "Processing...")
	            	return resolve()
	            setTimeout(waitForListItems, 130)
	        })()
	    })
	}

	ensureListIsGenerated().then(function(){
		//First set up section searching from table of contents
		let listItems = document.getElementsByTagName('LI')
		for(let i = 0; i < listItems.length; i++){
			listItems[i].addEventListener('click', ()=>{findSection(listItems[i])})
		}
		//then set up searching for matching paragraphs by clicking on a
		//paragraph in a doc
		let paragraphs
		for(let i = 0; i < docSlots.length; i++){
			paragraphs = docSlots[i].getElementsByTagName('P')
			//Put a click event on each paragraph indicating which doc its from
			for(let j = 0; j < paragraphs.length; j++){
				paragraphs[j].addEventListener('click', (e)=>{
					findParagraphs(i, e.target)
					//Phase 2: also trigger AI analysis if the AI panel is open
					let aiPanel = document.getElementById('ai-panel')
					if(aiPanel && aiPanel.style.display !== 'none'){
						analyzeClause(e.target)
					}
				})
			}
			//Also create an event on each header to scroll to it in others when clicked
			h1s = docSlots[i].getElementsByTagName('H1')
			h2s = docSlots[i].getElementsByTagName('H2')
			for(let j = 0; j < h1s.length; j++){
				h1s[j].addEventListener('click', ()=>{findSection(event.target)})
			}
			for(let j = 0; j < h2s.length; j++){
				h2s[j].addEventListener('click', ()=>{findSection(event.target)})
			}
		}
		//The following code sets up the feature to hide elements in the *table of contents*
		//with the arrow buttons
		let articles = document.getElementsByClassName("section")
		let allSections = Array.from(consoleBlock.getElementsByTagName('LI'))
		let articleHideButtons = document.getElementsByClassName("hide-section")
		//Go through all the sections and assign them which subsections to hide when clicked
		for(let i = 0; i < articleHideButtons.length; i++){
			//Find where the button was pressed, then hide all subsections after that
			//If already hidden, do the opposite
			articleHideButtons[i].addEventListener('click', ()=>{
				//Collapse/expand only — don't bubble to the <li>'s scroll-to-section handler
				event.stopPropagation()
				for(let j = allSections.indexOf(articles[i]) + 1; j < allSections.length; j++){
					//If we've reached the next section, stop hiding/showing
					if(allSections[j].classList.contains("section")){
						break
					}
					if(allSections[j].style.display !== "none"){
						allSections[j].style.display = "none"
						articleHideButtons[i].value = "▶"
					}
					else{
						allSections[j].style.display = ""
						articleHideButtons[i].value = "▼"
					}
				}
			})
			//If the section has changes, the subsections should start visible
			if(articles[i].classList.contains('changed')){
				//First change the button to reflect that the subsections are visible
				articleHideButtons[i].value = "▼"
				//Then actually show the subsections
				for(let j = allSections.indexOf(articles[i]) + 1; j < allSections.length; j++){
					if(allSections[j].classList.contains("section")){
						break
					}
					allSections[j].style.display = ""
				}
			}
		}
		//Also generate the definitions
		allDefinitions = popupScript.getDefs(docSlots)
		//Tell the popup script where the browser window sits on screen so it can
		//convert screen coordinates to client coordinates
		popupScript.setPosition([window.screenX, window.screenY])
		/*
		Start watching for mouse hovers
		The way this works is, when you move your mouse in a doc, it starts counting down a timer
		Moving your mouse again or scrolling will reset the timer
		If the timer reaches zero (so if you move your mouse into a doc and then dont move again),
		it will call the popupScript to generate a popup
		If you move your mouse off of the doc, it will cancel the timer
		This is also set up in the popups themselves, allowing you to hover terms in them
		*/
		for(let i = 0; i < docSlots.length-1; i++){
			docSlots[i].addEventListener('mousemove', () =>{
				clearTimeout(hoverTimer)
			})
			docBlocks[i].addEventListener('scroll', () =>{
				clearTimeout(hoverTimer)
			})
			docSlots[i].addEventListener('mousemove', (mouseEvent) => {
				clearTimeout(hoverTimer)
				hoverTimer = setTimeout(() => {
					let rect = docBlocks[i].getBoundingClientRect()
					let mousePos = [
						mouseEvent.clientX,
						mouseEvent.clientY
					]
					let hoveredElement = document.elementFromPoint(mousePos[0], mousePos[1])
					if(hoveredElement && !hoveredElement.classList.contains('doc'))
						window.popupScript.wrapWords(hoveredElement, mousePos, i, document)
				}, 1100)
			})
			docSlots[i].addEventListener('mouseout', () =>{
				clearTimeout(hoverTimer)
			})
		}

		//Add listeners to each 'expand' button to allow resizing
		let expandButtons = document.getElementsByClassName('expand')
		for(let i = 0; i < expandButtons.length; i++){
			//Hide the expand button if the docblock itself is hidden
			if(docBlocks[i].style.display === "none"){
				expandButtons[i].style.display = "none"
			}
			else{
				expandButtons[i].style.display = ""
				expandButtons[i].addEventListener("mousedown", (e) =>{
					mPos = e.x
					clickedDoc = i
					document.addEventListener("mousemove", rightExpand, false)
				}, false)
			}
		}
	})
}

//When you click on a section in the table of contents,
//scroll all docs to that section
function findSection(section){
	scrollScript.findSection(section, docSlots, docBlocks)
}

//When you click a paragraph, scroll all docs to that paragraph
function findParagraphs(whichDoc, paragraph){
	scrollScript.findMatchingParagraphs(paragraph, whichDoc, docSlots, docBlocks)
}

//Hide a doc
for(let i = 0; i < 2; i++){
	hideButtons[i].addEventListener('click', () =>{
		if(docSlots[i].style.display === "none"){
			//Show: restore the panel to its full comparison width
			currentlyShown[i] = true
			docSlots[i].style.display = "inline-block"
			hideButtons[i].innerText = '✕ Hide'
			docBlocks[i].style.flex = '1'
			docBlocks[i].style.width = ''
			docBlocks[i].style.minWidth = '320px'
			docBlocks[i].style.padding = '0 20px 32px'
			docBlocks[i].classList.remove('panel-collapsed')
			let existingLabel = docBlocks[i].querySelector('.collapsed-label')
			if(existingLabel) existingLabel.remove()
		}
		//Hide: collapse to a narrow ~64px strip showing just the "Unhide" button
		else{
			currentlyShown[i] = false
			docSlots[i].style.display = "none"
			hideButtons[i].innerText = 'Unhide'
			docBlocks[i].style.flex = 'none'
			docBlocks[i].style.width = '64px'
			docBlocks[i].style.minWidth = '64px'
			docBlocks[i].style.padding = '8px 4px'
			docBlocks[i].classList.add('panel-collapsed')
			//Vertical document-name label so the collapsed strip is identifiable
			let collapsedLabel = document.createElement('div')
			collapsedLabel.className = 'collapsed-label'
			collapsedLabel.innerText = docNicknames[i] || 'Version ' + (i+1)
			docBlocks[i].appendChild(collapsedLabel)
		}
		updateCompareButton()
	})
}

//Collapse / expand the sidebar to a thin strip via the arrow button in its
//header (standard sidebar pattern, replacing the old X + top-bar Contents button)
let sidebarCollapsed = false
document.getElementById('sidebar-collapse-btn').addEventListener('click', () => {
	let sidebar = document.getElementById('sidebar')
	sidebarCollapsed = !sidebarCollapsed
	if(sidebarCollapsed){
		sidebar.classList.add('collapsed')
		document.getElementById('sidebar-collapse-btn').innerText = '›'
	} else {
		sidebar.classList.remove('collapsed')
		document.getElementById('sidebar-collapse-btn').innerText = '‹'
	}
})

//Restart / "Start over" — reloads the page. Triggered by clicking the logo (the
//old Restart button has been removed; this remains the single restart function).
//If a deal is loaded, confirm first; if nothing is loaded, restart immediately.
function restartApp(){
	let hasDeal = docs.some(d => d !== null)
	if(hasDeal){
		let ok = window.confirm(
			'Start over? This clears the versions currently loaded. ' +
			'Save your session first if you want to keep it.')
		if(!ok) return // Cancel does nothing
	}
	window.location.reload()
}

//The logo acts as Start over: click, or keyboard Enter/Space.
;(function wireLogoRestart(){
	let logo = document.getElementById('app-title')
	if(!logo) return
	logo.addEventListener('click', restartApp)
	logo.addEventListener('keydown', (e) => {
		if(e.key === 'Enter' || e.key === ' ' || e.key === 'Spacebar'){
			e.preventDefault()
			restartApp()
		}
	})
})()

//The image button that activates the input field to upload files
let inputFileButtons = document.getElementsByClassName('file-button')

for(let i = 0; i < 2; i++){
	inputFileButtons[i].addEventListener('click', () => {
		event.target.closest('.doc-block').querySelector('input[type="file"]').click()
	})
}

//Triggered when a doc name is changed
function nameChange(){
	//Find out which block the nickname belongs to
	let nameChangedBlock = event.target.parentElement
	for(let i = 0; i < docBlocks.length; i++){
		if(docBlocks[i] === nameChangedBlock)
			docNicknames[i] = event.target.value
	}
}

//Triggered upon a file being uploaded
function fileAdded(){
	let buttonParent = event.target.parentElement
	let children = event.target.parentElement.childNodes

	//First get the file from the input that triggered the event
	let inputFile = event.target.files[0]
	if(!inputFile){
		alert("No file detected")
		return false
	}

	//Find out which slot the doc was added to
	let whichDoc = -1
	for(let i = 0; i < docBlocks.length; i++){
		if(docBlocks[i] === buttonParent)
			whichDoc = i
	}
	if(whichDoc === -1)
		throw "Could not find out which slot the file belongs to"

	//Use the standard File.name to validate and extract the filename
	if(!inputFile.name.toLowerCase().endsWith('.docx')){
		alert("You must upload a .docx file")
		return false
	}
	let filename = inputFile.name.replace(/\.docx$/i, '')
	docNicknames[whichDoc] = filename

	//Store the doc and change the title
	docs[whichDoc] = inputFile

	//Hide the upload card now that a file has been picked, and show the filename
	let uploadCard = event.target.closest('.doc-block').querySelector('.upload-card')
	// Don't hide the card - just update it to show uploaded state
	if(uploadCard) {
		uploadCard.classList.add('uploaded')
		let uploadBtn = uploadCard.querySelector('.file-button')
		if(uploadBtn) {
			uploadBtn.disabled = true
			uploadBtn.style.opacity = '0.4'
			uploadBtn.style.cursor = 'default'
			uploadBtn.innerText = '✓ Uploaded'
		}
		let label = uploadCard.querySelector('.upload-label')
		if(label) label.innerText = filename
		let titleInput = uploadCard.querySelector('.doc-title')
		if(titleInput) titleInput.style.display = 'none'
		let uploadText = docBlocks[whichDoc].querySelector('.upload-text')
		if(uploadText) uploadText.style.display = 'none'
	}
	currentlyShown[whichDoc] = true
	updateCompareButton()
	//The set of loaded versions changed, so any prior AI analysis (and its clause
	//history) is stale — reset the panel to welcome (keeping it open/closed as-is).
	resetAiPanel()
	//If this upload filled a newly-added slot, the re-compare button is now
	//showing — nudge the user to re-run the comparison
	if(document.getElementById('re-compare-button').style.display !== 'none'){
		showToast('Version added — click Re-Compare to update')
	}
	//Check if all docs are full
	docsFull()
}

//Check if all slots are full and a new one must be made
//If so, do so and update certain variables
//Force will make it create a new slot no matter what
function docsFull(force = false){
	if(!force){
		for(let i = 0; i < docs.length; i++){
			//If there's an empty slot left, no need to add a new one
			if(docs[i] === null)
				return
		}
	}
	
	//Update the arrays containing all docs/elements from all docs
	docs.push(null)
	let docNumber = docs.length
	document.getElementById('docs').insertAdjacentHTML('beforeend', docBlockTemplate())
	docBlocks = document.getElementsByClassName('doc-block')
	docSlots = document.getElementsByClassName('doc')
	docTitleSlots = document.getElementsByClassName('doc-title')
	uploadTextSlots = document.getElementsByClassName('upload-text')
	docNicknames.push(null)

	//Activate buttons in new docBlock
	let inputFileButtons = document.getElementsByClassName('file-button')
	inputFileButtons[docNumber-1].addEventListener('click', () => {
		event.target.closest('.doc-block').querySelector('input[type="file"]').click()
	})

	let hideButtons = document.getElementsByClassName('hide-button')
	hideButtons[docNumber-1].addEventListener('click', () => {
		if(docSlots[docNumber-1].style.display === "none"){
			//Show: restore the panel to its full comparison width
			currentlyShown[docNumber-1] = true
			docSlots[docNumber-1].style.display = "inline-block"
			hideButtons[docNumber-1].innerText = '✕ Hide'
			docBlocks[docNumber-1].style.flex = '1'
			docBlocks[docNumber-1].style.width = ''
			docBlocks[docNumber-1].style.minWidth = '320px'
			docBlocks[docNumber-1].style.padding = '0 20px 32px'
			docBlocks[docNumber-1].classList.remove('panel-collapsed')
			let existingLabel = docBlocks[docNumber-1].querySelector('.collapsed-label')
			if(existingLabel) existingLabel.remove()
		}
		//Hide: collapse to a narrow ~64px strip showing just the "Unhide" button
		else{
			currentlyShown[docNumber-1] = false
			docSlots[docNumber-1].style.display = "none"
			hideButtons[docNumber-1].innerText = 'Unhide'
			docBlocks[docNumber-1].style.flex = 'none'
			docBlocks[docNumber-1].style.width = '64px'
			docBlocks[docNumber-1].style.minWidth = '64px'
			docBlocks[docNumber-1].style.padding = '8px 4px'
			docBlocks[docNumber-1].classList.add('panel-collapsed')
			//Vertical document-name label so the collapsed strip is identifiable
			let collapsedLabel = document.createElement('div')
			collapsedLabel.className = 'collapsed-label'
			collapsedLabel.innerText = docNicknames[docNumber-1] || 'Version ' + docNumber
			docBlocks[docNumber-1].appendChild(collapsedLabel)
		}
		updateCompareButton()
	})
}

//Whenever we show, hide, or add a doc, we want to update the compare button 
//to reflect if a re-comparison would change things
function updateCompareButton(){
	compareButton = document.getElementById('compare-button')
	recompareButton = document.getElementById('re-compare-button')
	let singleBtn = document.getElementById('single-doc-btn')
	let loaded = docs.filter(d => d !== null).length

	//Single-document affordance: with only one version there's nothing to compare,
	//so offer "Analyze Single Doc" and disable Compare with a tooltip. Once a second
	//version is added, Compare/Re-Compare come back and single-doc mode ends.
	if(singleBtn){
		singleBtn.style.display =
			(loaded === 1 && !window.singleDocMode) ? "inline-block" : "none"
	}
	if(loaded < 2){
		compareButton.style.display = "block"
		recompareButton.style.display = "none"
		compareButton.disabled = true
		compareButton.classList.add('disabled')
		compareButton.title = "Add a second version to compare"
		return
	}
	//Two or more versions: Compare is live again
	compareButton.disabled = false
	compareButton.classList.remove('disabled')
	compareButton.title = ""
	if(arraysEqual(lastShown, currentlyShown) || lastShown.length === 0){
		compareButton.style.display = "block"
		recompareButton.style.display = "none"
	}
	else{
		compareButton.style.display = "none"
		recompareButton.style.display = "block"
	}
}

//The re-compare button simply clicks the main compare button
document.getElementById('re-compare-button').addEventListener('click', () =>{
	document.getElementById('compare-button').click()
})

//Brief toast notification at the bottom of the screen
function showToast(message){
	let existing = document.getElementById('toast')
	if(existing) existing.remove()
	let toast = document.createElement('div')
	toast.id = 'toast'
	toast.innerText = message
	toast.style.cssText = `
		position: fixed;
		bottom: 40px;
		left: 50%;
		transform: translateX(-50%);
		background: var(--navy);
		color: var(--gold);
		padding: 10px 24px;
		border-radius: 20px;
		font-size: 13px;
		font-weight: 600;
		letter-spacing: 0.5px;
		z-index: 1000;
		box-shadow: 0 4px 12px rgba(0,0,0,0.3);
		transition: opacity 0.4s;
	`
	document.body.appendChild(toast)
	setTimeout(() => { toast.style.opacity = '0' }, 1800)
	setTimeout(() => { toast.remove() }, 2200)
}

//Buy-side / sell-side toggle in the top bar. Both buttons route through selectSide()
//so a real change can re-run the on-screen analysis for the new side.
function selectSide(newSide){
	let changed = newSide !== window.negotiationSide
	window.negotiationSide = newSide
	let sideLabel = newSide === 'sellside' ? 'Sell-Side' : 'Buy-Side'
	document.getElementById('buyside-btn').classList.toggle('active', newSide === 'buyside')
	document.getElementById('sellside-btn').classList.toggle('active', newSide === 'sellside')
	showToast(sideLabel + ' mode active')
	//Phase 2: reflect the active side in the AI panel
	document.getElementById('ai-mode-indicator').innerText = '⚡ ' + sideLabel + ' AI'
	document.getElementById('ai-mode-badge').innerText = sideLabel + ' Mode'
	if(changed) onSideChanged()
}

//When the side actually changes while a result is on screen, re-run the analysis for
//the SAME clause under the new side so what's shown always matches the toggle.
//Does nothing (beyond storing the side, already done) if the panel is closed or still
//on its welcome state — i.e. nothing has been analyzed yet.
function onSideChanged(){
	let aiPanel = document.getElementById('ai-panel')
	let panelOpen = aiPanel && aiPanel.style.display !== 'none' && aiPanel.style.display !== ''
	let welcome = document.getElementById('ai-welcome-state')
	let onWelcome = !welcome || welcome.style.display !== 'none'
	//No clause analyzed, panel not open, or still on welcome → just keep the new side
	if(!lastAnalyzedClause || !panelOpen || onWelcome) return
	//Keep the user on the same tab if that tab exists in the new result
	let activeTab = document.querySelector('#ai-analysis .ai-tab.active')
	let preferredTabLabel = activeTab ? activeTab.textContent : null
	//Re-run as a normal analysis (counts toward usage / rate limit). The request-id
	//guard inside analyzeClause invalidates any in-flight request for the old side.
	analyzeClause(lastAnalyzedClause, preferredTabLabel)
}

document.getElementById('buyside-btn').addEventListener('click', () => selectSide('buyside'))
document.getElementById('sellside-btn').addEventListener('click', () => selectSide('sellside'))

window.negotiationSide = 'buyside'
//Tracks whether the last render was single-document (no comparison) mode
window.singleDocMode = false
//The clause element last sent for AI analysis, so a Buy/Sell side change can re-run it
//for the new side. Cleared by resetAiPanel().
let lastAnalyzedClause = null
//Monotonic id for AI requests. A response whose id is no longer the latest is ignored,
//so a late result for the old side (or a superseded clause) can never overwrite a
//newer request.
let aiRequestId = 0

//Checks the equivalence of two arrays
function arraysEqual(arr1, arr2) {
    if(arr1.length !== arr2.length)
        return false;
    for(let i = arr1.length; i--;) {
        if(arr1[i] !== arr2[i])
            return false;
    }
    return true;
}

//Built-in sample-agreement demo: fetches the bundled .docx versions from the
//server, loads them into doc slots as if the user had uploaded them, and kicks
//off a comparison automatically — so prospects can see the tool work without
//uploading their own confidential documents.
document.getElementById('load-sample-btn')
  .addEventListener('click', async () => {
    trackEvent('sample_click')
    try {
      let btn = document.getElementById('load-sample-btn')
      btn.innerText = 'Loading sample...'
      btn.disabled = true

      let res = await fetch('/api/sample-files')
      let data = await res.json()

      if(!data.files || data.files.length < 2){
        alert('Sample files not found. Please upload your own files.')
        btn.innerText = 'Try with sample agreement (4 versions)'
        btn.disabled = false
        return
      }

      // Fetch each file and convert to File objects
      let fileObjects = []
      for(let i = 0; i < data.files.length; i++){
        let fileRes = await fetch(data.files[i])
        let blob = await fileRes.blob()
        let filename = data.files[i].split('/').pop()
        let fileObj = new File([blob], filename,
          {type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'})
        fileObjects.push(fileObj)
      }

      // Ensure enough doc slots exist
      for(let i = 2; i < fileObjects.length; i++){
        docsFull(true)
      }

      // Load files into slots
      for(let i = 0; i < fileObjects.length; i++){
        docs[i] = fileObjects[i]
        let filename = fileObjects[i].name.replace(/\.docx$/i, '')
        docNicknames[i] = filename
        currentlyShown[i] = true
        let uploadCard = docBlocks[i].querySelector('.upload-card')
        if(uploadCard) uploadCard.style.display = 'none'
        let uploadText = docBlocks[i].querySelector('.upload-text')
        if(uploadText) uploadText.innerHTML = filename +
          ' loaded successfully'
      }

      // The comparison pipeline (readDocs) converts files.length - 1 docs, treating the last
      // slot as the trailing EMPTY placeholder the normal upload flow always leaves behind
      // (docsFull() adds an empty slot after every upload). The sample flow fills every slot
      // exactly, so WITHOUT a trailing empty slot the last version is dropped from conversion
      // and its panel renders empty. Add the trailing empty slot to restore that invariant.
      docsFull()

      updateCompareButton()

      // Hide the upload-only sample option
      let sampleArea = document.getElementById('sample-area')
      if(sampleArea) sampleArea.style.display = 'none'

      // Auto-click compare
      document.getElementById('compare-button').click()

    } catch(err) {
      console.error('Sample load error:', err)
      alert('Could not load sample files: ' + err.message)
      let btn = document.getElementById('load-sample-btn')
      btn.innerText = 'Try with sample agreement (4 versions)'
      btn.disabled = false
    }
  })

// Reset the AI panel to its welcome state WITHOUT changing whether it's open or
// closed. Called on any mode change (single-doc <-> comparison), on loadSession, and
// whenever the set of loaded versions changes — so a stale analysis (e.g. a single-
// draft "Draft Review") never carries across into a context where it no longer applies.
function resetAiPanel(){
  let clauseText = document.getElementById('ai-clause-text')
  if(clauseText) clauseText.innerText = ''
  let analysis = document.getElementById('ai-analysis')
  if(analysis) analysis.innerHTML = ''
  let result = document.getElementById('ai-result-state')
  if(result) result.style.display = 'none'
  let loading = document.getElementById('ai-loading-state')
  if(loading) loading.style.display = 'none'
  let error = document.getElementById('ai-error-state')
  if(error) error.style.display = 'none'
  let welcome = document.getElementById('ai-welcome-state')
  if(welcome) welcome.style.display = 'block'
  // The only cached "last analyzed clause" marker is the ai-selected class; drop it
  // so the next paragraph click re-runs analysis cleanly.
  let prevSelected = document.querySelector('p.ai-selected')
  if(prevSelected) prevSelected.classList.remove('ai-selected')
  // Forget the last analyzed clause so a side toggle won't re-run a now-stale clause,
  // and invalidate any in-flight request so its late result can't repopulate the panel.
  lastAnalyzedClause = null
  aiRequestId++
}

// ── Phase 2: clause analysis (calls the server /api/analyze-clause endpoint) ──
// preferredTabLabel: when re-running after a side change, the tab to keep active if it
// still exists in the new result (otherwise the first tab is active).
async function analyzeClause(paragraphElement, preferredTabLabel = null){
  let clone = paragraphElement.cloneNode(true)
  clone.querySelectorAll('del').forEach(el => el.remove())
  clone.querySelectorAll('input, button, .hide-article, .hide-paragraphs, .hide-section, .reveal-text').forEach(el => el.remove())
  let clauseText = (clone.innerText || clone.textContent || '').trim()
  clauseText = clauseText.replace(/^(ARTICLE\s+\d+\s+|[\d]+\.[\d]+\s+)/, '')
  if(clauseText.length < 20) return

  // Remember this clause so a Buy/Sell side change can re-run it, and claim a fresh
  // request id so any earlier in-flight request's result is ignored on arrival.
  lastAnalyzedClause = paragraphElement
  let myRequestId = ++aiRequestId
  // Side captured at request time — passed to displayAnalysis so the "Analysis for:"
  // label always matches the analysis that was actually run.
  let requestSide = window.negotiationSide || 'buyside'

  let prevSelected = document.querySelector('p.ai-selected')
  if(prevSelected) prevSelected.classList.remove('ai-selected')
  paragraphElement.classList.add('ai-selected')

  let aiPanel = document.getElementById('ai-panel')
  let aiToggleBtn = document.getElementById('ai-toggle-btn')
  aiPanel.style.display = 'flex'
  aiToggleBtn.classList.add('active')
  let docsEl = document.getElementById('docs')
  if(docsEl) docsEl.scrollLeft = docsEl.scrollWidth

  // Logged-out visitors are NOT blocked here — they get an anonymous free taste
  // (the server enforces the free-taste caps and returns free_taste_* when used up).

  document.getElementById('ai-welcome-state').style.display = 'none'
  document.getElementById('ai-loading-state').style.display = 'flex'
  document.getElementById('ai-result-state').style.display = 'none'
  document.getElementById('ai-error-state').style.display = 'none'

  // Collect clause history across all versions.
  // In single-document mode there is no history — send [] / totalVersions = 1 so the
  // server uses its single-draft prompt and doesn't speculate about prior changes.
  let clauseHistory = []
  let totalVersions
  if(window.singleDocMode){
    totalVersions = 1
  } else {
    for(let i = 0; i < docSlots.length; i++){
      if(!docs[i] || !docSlots[i] ||
         !docSlots[i].childNodes.length) continue
      let paragraphs = Array.from(
        docSlots[i].getElementsByTagName('p'))
      let validTexts = paragraphs.map(p => {
        let c = p.cloneNode(true)
        c.querySelectorAll('del').forEach(el => el.remove())
        c.querySelectorAll('input,button').forEach(
          el => el.remove())
        return (c.innerText || c.textContent || '').trim()
      }).filter(t => t.length > 20)
      if(validTexts.length === 0) continue
      try {
        let result = stringSimilarity.findBestMatch(
          clauseText, validTexts)
        if(result.bestMatch.rating > 0.3){
          clauseHistory.push({
            version: i + 1,
            versionName: docNicknames[i] ||
              'Version ' + (i + 1),
            text: result.bestMatch.target,
            similarity: result.bestMatch.rating
          })
        }
      } catch(e) {}
    }
    clauseHistory.sort((a, b) => a.version - b.version)

    totalVersions = docs.filter(d => d !== null).length
  }

  // ai_analysis is counted server-side in /api/analyze-clause (single source of truth),
  // so there is deliberately no client-side trackEvent here.
  try {
    let response = await fetch('/api/analyze-clause', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      credentials: 'same-origin',
      body: JSON.stringify({
        clauseText: clauseText,
        negotiationSide: requestSide,
        clauseHistory: clauseHistory,
        totalVersions: totalVersions
      })
    })
    // A newer request (e.g. the side was toggled again) superseded this one — ignore
    // this result so it can't overwrite the newer analysis, and don't count usage.
    if(myRequestId !== aiRequestId) return
    if(!response.ok){
      // Map the account-gating responses to the matching welcome card instead of a
      // generic error. The server is authoritative, so refresh /me afterwards.
      let body = null
      try { body = await response.json() } catch(e) {}
      if(myRequestId !== aiRequestId) return
      let code = body && body.error
      const gateCodes = ['login_required', 'trial_expired', 'trial_cap_reached',
        'monthly_cap', 'free_taste_used', 'free_taste_unavailable']
      if(gateCodes.indexOf(code) !== -1){
        showAiGate(code)
        // Only re-sync /me for logged-in gating outcomes; anonymous codes have no account.
        if(['trial_expired','trial_cap_reached','monthly_cap'].indexOf(code) !== -1){
          refreshAuth()
        }
        return
      }
      throw new Error('Server returned ' + response.status)
    }
    let data = await response.json()
    if(myRequestId !== aiRequestId) return
    if(data.error) throw new Error(data.error)
    displayAnalysis(data.analysis, clauseText, requestSide, preferredTabLabel,
      data.precedents, data.libraryCount, data.precedentPrimaryType)
    // Anonymous responses include freeLeft — show the remaining-free line under the tabs.
    if(typeof data.freeLeft === 'number') showFreeLeft(data.freeLeft)
    if(data.versionsAnalyzed > 1){
      let side = requestSide === 'sellside' ?
        'Sell-Side' : 'Buy-Side'
      document.getElementById('ai-mode-indicator')
        .innerText = '⚡ ' + side + ' AI · ' +
        data.versionsAnalyzed + ' versions analyzed'
    }

    // Track AI usage
    try {
      let usageKey = 'cc_ai_usage'
      let usage = JSON.parse(
        localStorage.getItem(usageKey) || '{}')
      let today = new Date().toISOString().substring(0,10)
      usage.total = (usage.total || 0) + 1
      usage.lastUsed = new Date().toISOString()
      usage.byDay = usage.byDay || {}
      usage.byDay[today] = (usage.byDay[today] || 0) + 1
      localStorage.setItem(usageKey, JSON.stringify(usage))

      // Update the usage display in the AI panel
      updateAiUsageDisplay()
    } catch(e) {
      // localStorage not available - ignore
    }

    // Server charged the quota — refresh the account menu's usage/trial figures.
    if(typeof refreshAuth === 'function') refreshAuth()
  } catch(err) {
    console.error('AI analysis error:', err)
    // Don't show a stale error for a request that was already superseded
    if(myRequestId !== aiRequestId) return
    document.getElementById('ai-loading-state')
      .style.display = 'none'
    document.getElementById('ai-error-state')
      .style.display = 'flex'
    document.getElementById('ai-error-message')
      .innerText = err.message ||
        'Analysis failed. Please try again.'
  }
}

// Strip preamble / wrapping quotes / asterisks Claude sometimes adds around the
// suggested language, so the copied text is only the contract language itself.
function cleanSuggestedLanguage(text){
  // Remove preamble up to and including a colon
  // e.g. "Add the following after the second sentence:"
  text = text.replace(/^[^“”"\*]*[:]\s*/s, '')

  // Remove surrounding asterisks and smart/regular quotes
  text = text.replace(/^\*+[“”"]?\s*/, '')
  text = text.replace(/\s*[“”"]\*+$/, '')
  text = text.replace(/^[“”"]\s*/, '')
  text = text.replace(/\s*[“”"]$/, '')

  // Also clean asterisk-wrapped italic markdown
  text = text.replace(/^\*([^*]+)\*$/, '$1')

  return text.trim()
}

// sideUsed: the negotiation side the analysis was actually run for ('buyside'/'sellside')
//   — rendered as the "Analysis for:" label so it can never disagree with the toggle.
// preferredTabLabel: if set and present in the new tabs, that tab starts active.
// Build the subtle "Precedents used" line shown after the Market text (and carried
// into Print, since buildAnalysisPrint copies the Market pane's innerHTML). Lists
// each cited deal by label (and year, unless the label already states it) linking
// to its public SEC source, plus the library size. Scoped to the primary clause
// type so secondary-type matches don't appear; falls back to all injected deals
// only if none match the primary type. Returns '' when no precedents were cited.
function buildPrecedentsUsedHtml(precedents, libraryCount, primaryType){
  if(!Array.isArray(precedents) || !precedents.length) return ''
  let scoped = primaryType
    ? precedents.filter(p => p.clause_type === primaryType)
    : []
  if(!scoped.length) scoped = precedents
  const esc = (s) => String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
  let items = scoped.map(p => {
    let label = p.label || 'Precedent'
    let yr = p.year != null ? String(p.year) : ''
    // Only append the year when the label doesn't already contain it.
    let text = esc(label) + (yr && label.indexOf(yr) === -1 ? ' (' + esc(yr) + ')' : '')
    let url = p.source_url || ''
    if(/^https?:\/\//i.test(url)){
      return '<a href="' + esc(url) + '" target="_blank" rel="noopener noreferrer">' +
        text + '</a>'
    }
    return text
  }).join('; ')
  let lib = (typeof libraryCount === 'number')
    ? '  ·  Library: ' + libraryCount + ' deal' + (libraryCount === 1 ? '' : 's')
    : ''
  return '<div class="precedents-used" style="margin-top:10px;font-size:11px;' +
    'line-height:1.5;color:#888;">Precedents used: ' + items + lib + '</div>'
}

function displayAnalysis(analysisText, clauseText, sideUsed, preferredTabLabel = null,
    precedentsUsed = null, libraryCount = null, precedentPrimaryType = null){
  // Hide loading, show result
  document.getElementById('ai-loading-state').style.display
    = 'none'
  document.getElementById('ai-result-state').style.display
    = 'flex'

  // Show the clause text
  let displayText = clauseText.length > 200
    ? clauseText.substring(0, 200) + '...'
    : clauseText
  document.getElementById('ai-clause-text').innerText =
    '"' + displayText + '"'

  // Parse the sections from Claude's response into tabs
  let suggestedContent = null // raw SUGGESTED LANGUAGE text; cleaned into the copy node below

  // Short tab labels keyed by the bold header Claude emits. Unknown headers
  // fall back to their raw text so new sections still get a tab.
  // In single-doc mode the Negotiation tab is relabelled "Draft Review" (there's no
  // negotiation history to analyze); every other label is unchanged.
  let tabLabels = {
    'WHAT THIS CLAUSE MEANS': 'Meaning',
    'NEGOTIATION ANALYSIS': window.singleDocMode ? 'Draft Review' : 'Negotiation',
    'MARKET CONTEXT': 'Market',
    // The suggestion section — new header + legacy headers all map to one tab.
    'SUGGESTED POSITION': 'Suggestion',
    'RECOMMENDED NEXT POSITION': 'Suggestion',
    'SUGGESTED LANGUAGE': 'Suggestion'
  }

  // Split by the bold headers Claude uses
  let sections = analysisText.split(/\*\*([^*]+)\*\*/)

  // sections will be: ['', 'HEADER1', 'content1',
  //   'HEADER2', 'content2', ...]
  let tabs = [] // { label, html } one entry per section found
  for(let i = 1; i < sections.length; i += 2){
    let header = sections[i].trim()
    let content = sections[i+1] ? sections[i+1].trim() : ''
    let label = tabLabels[header] || header
    let paneHtml = ''
    let isSuggestion = (header === 'SUGGESTED POSITION' ||
       header === 'RECOMMENDED NEXT POSITION' ||
       header === 'SUGGESTED LANGUAGE')

    if(isSuggestion){
      // The cleaned language is exactly what "Copy language" yields. Redline only
      // against this, so the leading rationale never appears as inserted text.
      let cleanLang = cleanSuggestedLanguage(content)
      // The one-sentence rationale is the preamble cleanSuggestedLanguage strips
      // (text up to and including the first colon). Show it as plain, non-redlined
      // text above the redline (trailing colon dropped for readability).
      let rationale = ''
      let pre = content.match(/^[^“”"\*]*[:]\s*/s)
      if(pre) rationale = pre[0].trim().replace(/:\s*$/, '')
      if(rationale){
        paneHtml += '<p class="suggestion-rationale">' + rationale + '</p>'
      }
      // Generate a visual redline diff between the original clause and the cleaned
      // suggested language (not the raw content, which may lead with the rationale).
      let diffed = htmldiff(
        '<span>' + clauseText + '</span>',
        '<span>' + cleanLang + '</span>'
      )
      paneHtml += '<div class="suggested-language suggested-diff">' +
        diffed + '</div>'
      // Hidden clean copy of the suggested language so the Copy button grabs the
      // final text only — not the struck-through deletions in the diff, and not
      // any preamble/quotes/asterisks (set as innerText after render, below).
      suggestedContent = content
      paneHtml += '<div class="suggested-clean" style="display:none"></div>'
      paneHtml += '<button class="copy-btn" onclick="' +
        'navigator.clipboard.writeText(' +
        'this.previousElementSibling.innerText)' +
        '.then(()=>{ this.innerText=\'Copied!\'; ' +
        'setTimeout(()=>this.innerText=\'Copy language\',2000)})"' +
        '>Copy language</button>'
    } else {
      // When no precedents matched this clause type, lead the Market tab with a
      // clear notice so the reader knows the commentary is NOT grounded in data.
      if(header === 'MARKET CONTEXT' &&
         (!Array.isArray(precedentsUsed) || precedentsUsed.length === 0)){
        paneHtml += '<div class="market-limited" style="margin:0 0 10px;padding:8px 12px;' +
          'background:#fdf6e3;border:1px solid #e8d8a8;border-radius:6px;color:#8a6d1a;' +
          'font-size:13px;font-weight:600;">⚠ Limited market data for this contract type</div>'
      }
      paneHtml += '<p>' + content + '</p>'
      // After the Market text, append the subtle "Precedents used" line so the
      // reader can see exactly which real deals grounded the analysis.
      if(header === 'MARKET CONTEXT'){
        paneHtml += buildPrecedentsUsedHtml(precedentsUsed, libraryCount, precedentPrimaryType)
      }
    }
    tabs.push({ label: label, html: paneHtml })
  }

  // Small label above the tabs stating which side this analysis is for. Built from
  // sideUsed (the side the request ran with), so it always matches the result shown.
  let sideUsedLabel = sideUsed === 'sellside' ? 'Sell-Side' : 'Buy-Side'
  // Side label on the left, the "Print analysis" button on the right of the same row.
  let printerSvg = '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">' +
    '<path d="M6 9V3h12v6h-2V5H8v4H6zm13 2H5a2 2 0 0 0-2 2v6h4v2h10v-2h4v-6a2 2 ' +
    '0 0 0-2-2zm-3 8H8v-4h8v4zm2-5a1 1 0 1 1 0-2 1 1 0 0 1 0 2z"/></svg>'
  let analysisHtml = '<div class="ai-side-row">' +
    '<div class="ai-side-label">Analysis for: ' + sideUsedLabel + '</div>' +
    '<button id="print-analysis-btn" class="print-analysis-btn" type="button">' +
    printerSvg + '<span>Print analysis</span></button>' +
    '</div>'

  // Remember the full clause + mode so "Print analysis" can build a complete,
  // print-only document (the on-screen clause quote is truncated to 200 chars).
  window._lastAnalysis = {
    clauseText: clauseText,
    sideLabel: sideUsedLabel,
    mode: window.singleDocMode ? 'Draft Review (single document)' : 'Negotiation'
  }

  // Keep the previously-viewed tab active if it still exists; otherwise first tab
  let activeIndex = 0
  if(preferredTabLabel){
    for(let t = 0; t < tabs.length; t++){
      if(tabs[t].label === preferredTabLabel){ activeIndex = t; break }
    }
  }

  if(tabs.length){
    // Tab bar — one button per section found
    analysisHtml += '<div id="ai-tabs">'
    for(let t = 0; t < tabs.length; t++){
      analysisHtml += '<button class="ai-tab' +
        (t === activeIndex ? ' active' : '') + '" data-tab="' + t + '">' +
        tabs[t].label + '</button>'
    }
    analysisHtml += '</div>'
    // One content pane per section
    for(let t = 0; t < tabs.length; t++){
      analysisHtml += '<div class="ai-tab-pane' +
        (t === activeIndex ? ' active' : '') + '" data-pane="' + t + '">' +
        tabs[t].html + '</div>'
    }
  } else {
    // Fallback if parsing fails - show raw text in a single untabbed pane
    analysisHtml += '<p>' + analysisText.replace(
      /\n/g, '</p><p>') + '</p>'
  }

  // Convert markdown strikethrough ~~text~~ to <del>
  analysisHtml = analysisHtml.replace(
    /~~([^~]+)~~/g, '<del>$1</del>')

  // Convert markdown bold **text** to <strong>
  analysisHtml = analysisHtml.replace(
    /\*\*([^*]+)\*\*/g, '<strong>$1</strong>')

  document.getElementById('ai-analysis').innerHTML =
    analysisHtml

  // Populate the hidden copy node as plain text, stripped of preamble/quotes/
  // asterisks, so "Copy language" yields only the final contract language.
  if(suggestedContent !== null){
    let cleanDiv = document.querySelector('#ai-analysis .suggested-clean')
    if(cleanDiv) cleanDiv.innerText = cleanSuggestedLanguage(suggestedContent)
  }

  // Wire the "Print analysis" button (only exists while a result is rendered)
  let printAnalysisBtn = document.getElementById('print-analysis-btn')
  if(printAnalysisBtn) printAnalysisBtn.addEventListener('click', printAnalysis)

  // Wire up tab switching with event listeners (not inline onclick)
  let tabBtns = document.querySelectorAll('#ai-analysis .ai-tab')
  let panes = document.querySelectorAll('#ai-analysis .ai-tab-pane')
  let panelBody = document.getElementById('ai-panel-body')
  tabBtns.forEach(btn => {
    btn.addEventListener('click', () => {
      let idx = btn.getAttribute('data-tab')
      tabBtns.forEach(b => b.classList.toggle(
        'active', b.getAttribute('data-tab') === idx))
      panes.forEach(p => p.classList.toggle(
        'active', p.getAttribute('data-pane') === idx))
      // Scroll the panel to the top when switching tabs
      if(panelBody) panelBody.scrollTop = 0
    })
  })

  // New analysis loaded: scroll the panel back to the top
  if(panelBody) panelBody.scrollTop = 0
}

// Wire up the retry button
document.getElementById('ai-retry-btn')
  .addEventListener('click', () => {
    let selected = document.querySelector('p.ai-selected')
    if(selected) analyzeClause(selected)
  })

// SAVE SESSION
async function saveSession() {
  trackEvent('session_save')
  try {
    // Build session object
    let sessionDocs = []
    for(let i = 0; i < docs.length; i++) {
      if(docs[i] === null) continue
      // Read file as base64
      let arrayBuffer = await docs[i].arrayBuffer()
      let uint8 = new Uint8Array(arrayBuffer)
      let binary = ''
      uint8.forEach(b => binary += String.fromCharCode(b))
      let base64 = btoa(binary)
      sessionDocs.push({
        name: docNicknames[i] || 'Version ' + (i+1),
        filename: docs[i].name,
        data: base64
      })
    }

    if(sessionDocs.length === 0) {
      alert('No documents to save.')
      return
    }

    let session = {
      version: '2.0',
      saved: new Date().toISOString(),
      app: 'ContractsCompare',
      documents: sessionDocs
    }

    // Serialize + build a descriptive filename
    let json = JSON.stringify(session)
    let firstName = (docNicknames[0] || 'session')
      .replace(/[^a-zA-Z0-9]/g, '_')
      .substring(0, 30)
    let dateStr = new Date().toISOString()
      .substring(0,10)

    // Try File System Access API first (Chrome/Edge)
    // This shows a real "Save As" dialog
    if(window.showSaveFilePicker) {
      try {
        let fileHandle = await window.showSaveFilePicker({
          suggestedName: 'CC_' + firstName + '_' +
            dateStr + '.maer',
          types: [{
            description: 'ContractsCompare Session',
            accept: {'application/json': ['.maer']}
          }]
        })
        let writable = await fileHandle.createWritable()
        await writable.write(json)
        await writable.close()
        showToast('Session saved successfully')
        return
      } catch(e) {
        // User cancelled or API failed
        if(e.name === 'AbortError') return
        // Fall through to download method
      }
    }

    // Fallback: automatic download to Downloads folder
    // (Safari, Firefox, older browsers)
    let blob = new Blob([json], {type: 'application/json'})
    let url = URL.createObjectURL(blob)
    let a = document.createElement('a')
    a.href = url
    a.download = 'CC_' + firstName + '_' +
      dateStr + '.maer'
    a.click()
    URL.revokeObjectURL(url)
    showToast('Saved to Downloads: CC_' +
      firstName + '_' + dateStr + '.maer')
  } catch(err) {
    console.error('Save error:', err)
    alert('Save failed: ' + err.message)
  }
}

// LOAD SESSION
async function loadSession(file) {
  try {
    let text = await file.text()
    let session = JSON.parse(text)

    if(!session.documents ||
       session.documents.length === 0) {
      alert('Invalid session file.')
      return
    }

    if(session.app !== 'ContractsCompare') {
      alert('This file was not created by ContractsCompare.')
      return
    }

    showToast('Loading session...')
    //Anonymous usage count: a valid session is being loaded
    trackEvent('session_load')

    //Clear any analysis from the previous session immediately (runComparison() at the
    //end also resets, but this avoids showing stale content during the load).
    resetAiPanel()

    let needed = session.documents.length

    // STEP 1: Reset docs array to correct size
    // Fill with nulls up to needed count
    docs = new Array(needed).fill(null)
    docNicknames = new Array(needed).fill(null)
    currentlyShown = new Array(needed).fill(false)

    // STEP 2: Create DOM slots
    // We always start with 2 slots in HTML; create additional ones needed.
    // NOTE: the block MUST include .doc-title and .upload-text — the compare
    // loop indexes docTitleSlots[i]/uploadTextSlots[i] in parallel with
    // docBlocks, so omitting them misaligns the collections and throws mid-compare.
    let extraNeeded = Math.max(0, needed - 2)
    for(let i = 0; i < extraNeeded; i++) {
      let newBlock = document.createElement('div')
      newBlock.className = 'doc-block'
      newBlock.innerHTML = `
        <input hidden type="file" accept=".docx"
          onchange="fileAdded()"/>
        <div class="upload-card uploaded">
          <div class="upload-icon">📄</div>
          <p class="upload-label">Loading...</p>
          <button class="file-button nav-btn"
            disabled style="opacity:0.4">
            ✓ Uploaded
          </button>
          <input class="doc-title" onClick="this.select()"
            value="" onchange="nameChange()"
            placeholder="Version name..." style="display:none">
        </div>
        <p class="upload-text"></p>
        <button class="hide-button"
          style="display:none">✕ Hide</button>
        <p class="doc"></p>`
      document.getElementById('docs')
        .appendChild(newBlock)
    }

    // STEP 3: Wait for DOM to fully render
    await new Promise(r => setTimeout(r, 200))

    // STEP 4: Refresh ALL live collections
    docBlocks = document.getElementsByClassName('doc-block')
    docSlots = document.getElementsByClassName('doc')
    docTitleSlots = document.getElementsByClassName('doc-title')
    uploadTextSlots = document.getElementsByClassName('upload-text')

    // STEP 5: Populate each slot
    for(let i = 0; i < needed; i++) {
      let docData = session.documents[i]

      // Convert base64 to File
      let binary = atob(docData.data)
      let bytes = new Uint8Array(binary.length)
      for(let j = 0; j < binary.length; j++) {
        bytes[j] = binary.charCodeAt(j)
      }
      let blob = new Blob([bytes], {
        type: 'application/vnd.openxmlformats-' +
          'officedocument.wordprocessingml.document'
      })
      let fileObj = new File([blob], docData.filename,
        {type: blob.type})

      docs[i] = fileObj
      docNicknames[i] = docData.name
      currentlyShown[i] = true

      // Update card UI
      let block = docBlocks[i]
      if(block) {
        let card = block.querySelector('.upload-card')
        if(card) {
          card.classList.add('uploaded')
          let lbl = card.querySelector('.upload-label')
          if(lbl) lbl.innerText = docData.name
          let btn = card.querySelector('.file-button')
          if(btn) {
            btn.disabled = true
            btn.style.opacity = '0.4'
            btn.innerText = '✓ Uploaded'
          }
        }
        // Make block visible
        block.style.display = 'inline-flex'
      }
    }

    // STEP 6: Hide session UI
    let loadArea = document.getElementById(
      'load-session-area')
    if(loadArea) loadArea.style.display = 'none'
    let orDiv = document.getElementById(
      'upload-or-divider')
    if(orDiv) orDiv.style.display = 'none'
    let sampleArea = document.getElementById(
      'sample-area')
    if(sampleArea) sampleArea.style.display = 'none'

    // STEP 7: Trigger compare
    updateCompareButton()

    // Ensure trailing empty slot exists for comparison engine
    // (readDocs processes files.length - 1, so without this the last
    //  real version would be dropped)
    docsFull(true)
    await new Promise(r => setTimeout(r, 100))

    // A one-document session has nothing to compare — render it in single-doc mode.
    // (The Compare button is disabled with only one version, so .click() wouldn't fire.)
    if(needed === 1){
      showToast('Session loaded — analyzing...')
      setTimeout(() => {
        runComparison(true)
      }, 500)
    } else {
      showToast('Session loaded — comparing...')
      setTimeout(() => {
        document.getElementById('compare-button').click()
      }, 500)
    }

  } catch(err) {
    console.error('Load session error:', err)
    alert('Could not load session: ' + err.message)
  }
}

// Wire up buttons
document.getElementById('save-session-btn')
  .addEventListener('click', saveSession)

document.getElementById('load-session-input')
  .addEventListener('change', (e) => {
    if(e.target.files[0]) {
      loadSession(e.target.files[0])
      e.target.value = '' // reset so same file can reload
    }
  })

// ── Phase 2: AI Panel controls (UI shell only — no Claude API calls yet) ──
document.getElementById('ai-toggle-btn')
  .addEventListener('click', () => {
    let panel = document.getElementById('ai-panel')
    let btn = document.getElementById('ai-toggle-btn')
    if(panel.style.display === 'none' ||
       panel.style.display === ''){
      panel.style.display = 'flex'
      btn.classList.add('active')
      // Scroll the document row to the far right so the AI panel column is visible
      setTimeout(() => {
        let docsEl = document.getElementById('docs')
        if(docsEl) docsEl.scrollLeft = docsEl.scrollWidth
      }, 50)
    } else {
      panel.style.display = 'none'
      btn.classList.remove('active')
    }
  })

document.getElementById('ai-panel-close')
  .addEventListener('click', () => {
    document.getElementById('ai-panel').style.display = 'none'
    document.getElementById('ai-toggle-btn')
      .classList.remove('active')
  })

// ── AI usage tracking (localStorage, per-browser; server-side comes in Phase 3) ──
function updateAiUsageDisplay() {
  try {
    let usage = JSON.parse(
      localStorage.getItem('cc_ai_usage') || '{}')
    let total = usage.total || 0
    let counter = document.getElementById(
      'ai-usage-counter')
    if(counter) {
      counter.innerText = total + ' ' +
        (total === 1 ? 'analysis' : 'analyses') + ' run'
    }
  } catch(e) {}
}

// Simple admin/monitoring view — call ccUsageStats() from the browser console
function getUsageStats() {
  try {
    let usage = JSON.parse(
      localStorage.getItem('cc_ai_usage') || '{}')
    console.log('=== ContractsCompare AI Usage ===')
    console.log('Total analyses:', usage.total || 0)
    console.log('Last used:', usage.lastUsed || 'never')
    console.log('By day:', usage.byDay || {})
    console.log('=================================')
    return usage
  } catch(e) {
    return {}
  }
}

// Expose globally so you can check from console
window.ccUsageStats = getUsageStats

// Show usage count on page load
updateAiUsageDisplay()

// Anonymous page-load count (counts only; no identifiers)
trackEvent('page_load')

// ──────────────────────────────────────────────────────────────────────────────
// Accounts UI + AI gating (Phase 3b parts 2/3). The free comparison tool stays
// public; only the AI panel reflects auth state. Server /api/analyze-clause is the
// authoritative gate — these are presentation + the auth flows.
// ──────────────────────────────────────────────────────────────────────────────
window.authUser = null

// The server count is the source of truth now — keep the old localStorage counter
// out of the way.
;(function hideLegacyUsageCounter(){
  let c = document.getElementById('ai-usage-counter')
  if(c) c.style.display = 'none'
})()

// Show the correct AI welcome / gate card. Pass a server error code to force a
// specific card; otherwise it is derived from window.authUser.
function updateAiWelcome(forceCode){
  const map = {
    def: 'ai-welcome-default',
    signup: 'ai-welcome-signup',
    expired: 'ai-welcome-expired',
    cap: 'ai-welcome-cap'
  }
  let which = 'def'
  if(forceCode === 'login_required'){
    which = 'signup'
    setSignupCard('Try AI analysis', 'Try AI analysis on 2 clauses, no signup needed.')
  } else if(forceCode === 'free_taste_used'){
    which = 'signup'
    setSignupCard('You have used your free analyses',
      'Create a free account for 30 days of full access.')
  } else if(forceCode === 'free_taste_unavailable'){
    which = 'signup'
    setSignupCard('Free previews are paused for today',
      'Create a free account to continue.')
  }
  else if(forceCode === 'trial_expired') which = 'expired'
  else if(forceCode === 'trial_cap_reached') which = 'cap'
  else if(forceCode === 'monthly_cap') which = 'def' // handled via toast
  else {
    const u = window.authUser
    if(!u){
      which = 'signup'
      setSignupCard('Try AI analysis', 'Try AI analysis on 2 clauses, no signup needed.')
    }
    else if(u.plan === 'paid') which = 'def'
    else if(u.plan === 'expired') which = 'expired'
    else if(u.trial_ends_at &&
            new Date(u.trial_ends_at).getTime() <= Date.now()) which = 'expired'
    else if((u.ai_uses_total || 0) >= (u.ai_cap || 100)) which = 'cap'
    else which = 'def'
  }
  for(const k in map){
    const el = document.getElementById(map[k])
    if(el) el.style.display = (k === which) ? 'block' : 'none'
  }
}

// Set the heading/body of the (reused) logged-out signup card.
function setSignupCard(title, text){
  const t = document.getElementById('ai-signup-title')
  const p = document.getElementById('ai-signup-text')
  if(t) t.innerText = title
  if(p) p.innerText = text
}

// Small "N free analysis left" line under the tabs for anonymous visitors, with a
// link that opens the Sign up tab.
function showFreeLeft(n){
  const host = document.getElementById('ai-analysis')
  if(!host) return
  const existing = host.querySelector('.ai-free-left')
  if(existing) existing.remove()
  const line = document.createElement('div')
  line.className = 'ai-free-left'
  const word = (n === 1) ? 'analysis' : 'analyses'
  line.innerHTML = n + ' free ' + word + ' left · ' +
    '<a href="#" class="ai-free-signup">Create free account</a>'
  const tabs = host.querySelector('#ai-tabs')
  if(tabs) host.insertBefore(line, tabs.nextSibling)
  else host.insertBefore(line, host.firstChild)
  const link = line.querySelector('.ai-free-signup')
  if(link) link.addEventListener('click', (e) => {
    e.preventDefault(); openAuthModal('signup')
  })
}

// Reset the AI panel to the welcome/gate view (no spinner, no result).
function showAiGate(forceCode){
  let l = document.getElementById('ai-loading-state'); if(l) l.style.display = 'none'
  let r = document.getElementById('ai-result-state'); if(r) r.style.display = 'none'
  let e = document.getElementById('ai-error-state'); if(e) e.style.display = 'none'
  let w = document.getElementById('ai-welcome-state'); if(w) w.style.display = 'block'
  updateAiWelcome(forceCode)
  if(forceCode === 'monthly_cap'){
    showToast('Monthly limit reached — it resets at the start of next month.')
  }
}

// Reflect auth state in the top-bar Account button + dropdown menu.
function updateAccountUI(){
  const btn = document.getElementById('account-btn')
  const menu = document.getElementById('account-menu')
  const loginLink = document.getElementById('login-link')
  const u = window.authUser
  if(!btn) return
  if(!u){
    btn.innerText = 'Start free trial'
    btn.classList.add('primary')                 // Primary style when logged out
    if(loginLink) loginLink.style.display = ''   // show "Log in" when logged out
    if(menu) menu.style.display = 'none'
    return
  }
  btn.innerText = 'My Account'
  btn.classList.remove('primary')                // Secondary style when logged in
  if(loginLink) loginLink.style.display = 'none' // hidden when logged in
  const emailEl = document.getElementById('account-email')
  const statusEl = document.getElementById('account-status')
  const usesEl = document.getElementById('account-uses')
  if(emailEl) emailEl.innerText = u.email || ''

  const sub = u.subscription_status || null
  const isActive = sub === 'active' || sub === 'trialing'
  const tierLabel = planLabel(u.plan_tier)
  if(statusEl){
    if(isActive){
      statusEl.innerText = 'Plan: ' + (tierLabel ? tierLabel + ' ' : '') + '(active)'
    } else if(sub === 'past_due'){
      statusEl.innerText = 'Payment failed — please update your card'
    } else if(sub === 'canceled' || sub === 'unpaid' || sub === 'incomplete_expired'){
      statusEl.innerText = 'Subscription ended'
    } else if(u.plan === 'expired' ||
            (u.trial_ends_at && new Date(u.trial_ends_at).getTime() <= Date.now())){
      statusEl.innerText = 'Trial: ended'
    } else {
      statusEl.innerText = 'Trial: ' + (u.days_left != null ? u.days_left : 0) + ' days left'
    }
  }
  if(usesEl){
    if(isActive){
      usesEl.style.display = 'none'
    } else {
      usesEl.style.display = ''
      usesEl.innerText = 'Analyses used: ' + (u.ai_uses_total || 0) + ' of ' + (u.ai_cap || 100)
    }
  }

  // Billing controls: Subscribe (when not active) and Manage billing (when there's
  // a Stripe customer). past_due keeps only Manage billing so the card can be fixed.
  const billingWrap = document.getElementById('account-billing')
  const subscribeWrap = document.getElementById('account-subscribe')
  const manageBtn = document.getElementById('account-manage-billing')
  const showSubscribe = !isActive && sub !== 'past_due'
  const showManage = !!u.has_stripe_customer
  if(billingWrap) billingWrap.style.display = (showSubscribe || showManage) ? '' : 'none'
  if(subscribeWrap) subscribeWrap.style.display = showSubscribe ? '' : 'none'
  if(manageBtn) manageBtn.style.display = showManage ? '' : 'none'
}

function planLabel(tier){
  if(tier === 'annual') return 'Annual'
  if(tier === 'monthly') return 'Monthly'
  if(tier === 'founding') return 'Founding'
  return ''
}

// ── Billing actions (Stripe Checkout / Portal are redirects) ──────────────────
async function startCheckout(plan){
  try {
    const res = await fetch('/api/billing/checkout', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify({ plan: plan })
    })
    const data = await res.json().catch(() => ({}))
    if(res.ok && data.url){ window.location.href = data.url; return }
    if(res.status === 401){ openAuthModal('login'); return }
    showToast(data.message || 'Could not start checkout. Please try again.')
  } catch(e){
    showToast('Could not start checkout. Please try again.')
  }
}
async function openBillingPortal(){
  try {
    const res = await fetch('/api/billing/portal', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      body: '{}'
    })
    const data = await res.json().catch(() => ({}))
    if(res.ok && data.url){ window.location.href = data.url; return }
    if(res.status === 401){ openAuthModal('login'); return }
    showToast(data.message || 'Could not open billing. Please try again.')
  } catch(e){
    showToast('Could not open billing. Please try again.')
  }
}

// GET /api/auth/me → set logged-in state. Never throws / never blocks the page.
async function refreshAuth(){
  try {
    const res = await fetch('/api/auth/me', { credentials: 'same-origin' })
    if(res.ok){ window.authUser = await res.json() }
    else { window.authUser = null }
  } catch(e) {
    window.authUser = null
  }
  updateAccountUI()
  // Only repaint the welcome card if the panel is on the welcome state.
  let w = document.getElementById('ai-welcome-state')
  if(w && w.style.display !== 'none') updateAiWelcome()
}

// Resend a verification email. Always shows a generic confirmation (the server
// never reveals whether the account exists); a 429 shows the rate-limit message.
async function resendVerification(email, msgId){
  email = (email || '').trim()
  if(!email){ return setAuthMsg(msgId, 'Enter your email above first.') }
  setAuthMsg(msgId, 'Sending…')
  try {
    const res = await fetch('/api/auth/resend-verification', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify({ email })
    })
    const data = await res.json().catch(() => ({}))
    if(res.status === 429){
      setAuthMsg(msgId, data.error || 'Too many attempts. Please wait a minute and try again.')
    } else {
      setAuthMsg(msgId, data.message ||
        'If that account exists and is unverified, a new verification link has been sent.')
    }
  } catch(e) {
    setAuthMsg(msgId, 'Network error. Please try again.')
  }
}

// ── Auth modal ──
function openAuthModal(tab){
  const m = document.getElementById('auth-modal')
  if(!m) return
  m.style.display = 'block'
  switchAuthTab(tab || 'signup')
  if((tab || 'signup') === 'signup') trackEvent('signup_modal_open')
}
function closeAuthModal(){
  const m = document.getElementById('auth-modal')
  if(m) m.style.display = 'none'
  // clear transient messages/errors
  document.querySelectorAll('#auth-modal .auth-error, #auth-modal .auth-msg')
    .forEach(el => { el.classList.remove('show'); el.innerText = '' })
}
function switchAuthTab(tab){
  document.querySelectorAll('.auth-tab').forEach(t =>
    t.classList.toggle('active', t.getAttribute('data-tab') === tab))
  const panes = { signup: 'auth-signup', login: 'auth-login',
    forgot: 'auth-forgot', reset: 'auth-reset' }
  for(const k in panes){
    const el = document.getElementById(panes[k])
    if(el) el.classList.toggle('active', k === tab)
  }
}
function setAuthError(id, msg){
  const el = document.getElementById(id)
  if(el){ el.innerText = msg || ''; el.classList.toggle('show', !!msg) }
}
function setAuthMsg(id, msg){
  const el = document.getElementById(id)
  if(el){ el.innerText = msg || ''; el.classList.toggle('show', !!msg) }
}

// Wire everything once the DOM references exist (script is at end of body).
;(function wireAccounts(){
  const accountBtn = document.getElementById('account-btn')
  const accountMenu = document.getElementById('account-menu')
  if(accountBtn){
    accountBtn.addEventListener('click', (e) => {
      e.stopPropagation()
      if(!window.authUser){ openAuthModal('signup') }
      else if(accountMenu){
        accountMenu.style.display =
          accountMenu.style.display === 'none' ? 'block' : 'none'
      }
    })
  }
  // Click-away closes the account menu.
  document.addEventListener('click', (e) => {
    if(accountMenu && accountMenu.style.display === 'block'){
      const wrap = document.getElementById('account-wrap')
      if(wrap && !wrap.contains(e.target)) accountMenu.style.display = 'none'
    }
  })

  const logoutBtn = document.getElementById('logout-btn')
  if(logoutBtn){
    logoutBtn.addEventListener('click', async () => {
      // Content-Type must be application/json — the auth router requires it on POSTs.
      try {
        await fetch('/api/auth/logout', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'same-origin',
          body: '{}'
        })
      } catch(e) {}
      window.authUser = null
      if(accountMenu) accountMenu.style.display = 'none'
      updateAccountUI()
      showAiGate() // back to the signup welcome card
      showToast('Logged out')
    })
  }

  // Subscribe buttons (account menu + trial-ended/cap gating cards) and Manage
  // billing — delegated so dynamically-shown buttons are covered. Each Subscribe
  // button carries data-plan (annual|monthly).
  document.addEventListener('click', (e) => {
    const t = e.target
    if(!t || !t.closest) return
    const subBtn = t.closest('.acct-sub-btn, .gate-subscribe')
    if(subBtn){ e.preventDefault(); startCheckout(subBtn.getAttribute('data-plan') || 'annual'); return }
    if(t.closest('#account-manage-billing')){ e.preventDefault(); openBillingPortal() }
  })

  // Top-bar "Log in" text link → auth modal on the Log in tab.
  const loginLink = document.getElementById('login-link')
  if(loginLink) loginLink.addEventListener('click', (e) => {
    e.stopPropagation(); openAuthModal('login')
  })

  // Modal open/close
  const closeBtn = document.getElementById('auth-modal-close')
  if(closeBtn) closeBtn.addEventListener('click', closeAuthModal)
  const overlay = document.getElementById('auth-modal-overlay')
  if(overlay) overlay.addEventListener('click', closeAuthModal)
  document.querySelectorAll('.auth-tab').forEach(t =>
    t.addEventListener('click', () => switchAuthTab(t.getAttribute('data-tab'))))

  // In-modal switch links at the bottom of the Sign up / Log in tabs.
  document.querySelectorAll('.auth-switch-link').forEach(l =>
    l.addEventListener('click', () => switchAuthTab(l.getAttribute('data-switch'))))

  // AI welcome signup button + "Already have an account? Log in" link
  const aiSignupBtn = document.getElementById('ai-signup-btn')
  if(aiSignupBtn) aiSignupBtn.addEventListener('click', () => openAuthModal('signup'))
  const aiLoginLink = document.getElementById('ai-login-link')
  if(aiLoginLink) aiLoginLink.addEventListener('click', () => openAuthModal('login'))

  // Resend-verification buttons (post-signup "check your email" + unverified login).
  const liResend = document.getElementById('li-resend')
  if(liResend) liResend.addEventListener('click', () => resendVerification(
    window._pendingVerifyEmail || (document.getElementById('li-email').value || ''),
    'li-resend-msg'))
  const suResend = document.getElementById('su-resend')
  if(suResend) suResend.addEventListener('click', () => resendVerification(
    window._pendingVerifyEmail || (document.getElementById('su-email').value || ''),
    'su-resend-msg'))

  // ── Sign up ──
  const signupForm = document.getElementById('auth-signup')
  if(signupForm){
    signupForm.addEventListener('submit', async (e) => {
      e.preventDefault()
      setAuthError('su-error', ''); setAuthMsg('su-msg', '')
      const email = (document.getElementById('su-email').value || '').trim()
      const password = document.getElementById('su-password').value || ''
      const agree = document.getElementById('su-agree').checked
      if(!email || email.indexOf('@') === -1){
        return setAuthError('su-error', 'Enter a valid email address.')
      }
      if(password.length < 12){
        return setAuthError('su-error', 'Password must be at least 12 characters.')
      }
      if(!agree){
        return setAuthError('su-error',
          'Please agree to the Terms of Service and Privacy Policy.')
      }
      try {
        const res = await fetch('/api/auth/signup', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'same-origin',
          body: JSON.stringify({ email, password })
        })
        const data = await res.json().catch(() => ({}))
        if(res.ok && data.ok){
          signupForm.reset()
          window._pendingVerifyEmail = email // remembered for the Resend button
          setAuthMsg('su-msg', 'Check your email to verify your account. ' +
            'If you don’t see it, check your spam folder.')
          const w = document.getElementById('su-resend-wrap')
          if(w) w.style.display = ''
          setAuthMsg('su-resend-msg', '')
        } else {
          setAuthError('su-error', data.error || 'Could not sign up. Please try again.')
        }
      } catch(err) {
        setAuthError('su-error', 'Network error. Please try again.')
      }
    })
  }

  // ── Log in ──
  const loginForm = document.getElementById('auth-login')
  if(loginForm){
    loginForm.addEventListener('submit', async (e) => {
      e.preventDefault()
      setAuthError('li-error', '')
      const liUnv = document.getElementById('li-unverified')
      if(liUnv) liUnv.style.display = 'none'
      const email = (document.getElementById('li-email').value || '').trim()
      const password = document.getElementById('li-password').value || ''
      try {
        const res = await fetch('/api/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'same-origin',
          body: JSON.stringify({ email, password })
        })
        const data = await res.json().catch(() => ({}))
        if(res.ok && data.ok){
          loginForm.reset()
          closeAuthModal()
          await refreshAuth()
          showAiGate() // repaint welcome for the now logged-in user
          showToast('Logged in')
        } else if(res.status === 403 && data.code === 'email_unverified'){
          // Correct password but unverified: offer a one-click resend. Use an
          // explicit 'block' (not '') — .auth-msg is display:none by default, so an
          // empty inline value would fall back to hidden.
          window._pendingVerifyEmail = email
          setAuthMsg('li-resend-msg', '')
          if(liUnv) liUnv.style.display = 'block'
        } else {
          setAuthError('li-error', data.error || 'Invalid email or password.')
        }
      } catch(err) {
        setAuthError('li-error', 'Network error. Please try again.')
      }
    })
  }

  // ── Forgot password ──
  const forgotForm = document.getElementById('auth-forgot')
  if(forgotForm){
    forgotForm.addEventListener('submit', async (e) => {
      e.preventDefault()
      setAuthError('fg-error', ''); setAuthMsg('fg-msg', '')
      const email = (document.getElementById('fg-email').value || '').trim()
      try {
        const res = await fetch('/api/auth/forgot', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'same-origin',
          body: JSON.stringify({ email })
        })
        const data = await res.json().catch(() => ({}))
        setAuthMsg('fg-msg', data.message ||
          'If that account exists, a reset link has been sent.')
      } catch(err) {
        setAuthError('fg-error', 'Network error. Please try again.')
      }
    })
  }

  // ── Reset password (opened via ?reset=TOKEN) ──
  const resetForm = document.getElementById('auth-reset')
  if(resetForm){
    resetForm.addEventListener('submit', async (e) => {
      e.preventDefault()
      setAuthError('rs-error', ''); setAuthMsg('rs-msg', '')
      const password = document.getElementById('rs-password').value || ''
      if(password.length < 12){
        return setAuthError('rs-error', 'Password must be at least 12 characters.')
      }
      try {
        const res = await fetch('/api/auth/reset', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'same-origin',
          body: JSON.stringify({ token: window._resetToken || '', password })
        })
        const data = await res.json().catch(() => ({}))
        if(res.ok && data.ok){
          resetForm.reset()
          setAuthMsg('rs-msg', 'Password updated. You can now log in.')
          setTimeout(() => { closeAuthModal(); switchAuthTab('login') }, 1200)
        } else {
          setAuthError('rs-error', data.error || 'Invalid or expired link.')
        }
      } catch(err) {
        setAuthError('rs-error', 'Network error. Please try again.')
      }
    })
  }
})()

// On load: read ?verify / ?reset, then refresh auth state.
;(async function initAccounts(){
  const params = new URLSearchParams(window.location.search)

  const verifyToken = params.get('verify')
  if(verifyToken){
    try {
      const res = await fetch('/api/auth/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ token: verifyToken })
      })
      const data = await res.json().catch(() => ({}))
      if(res.ok && data.ok){
        showToast('Email verified. Your 30-day trial has started.')
      } else {
        showToast('That verification link is invalid or has expired.')
      }
    } catch(e) {}
    params.delete('verify')
    history.replaceState({}, '', window.location.pathname +
      (params.toString() ? '?' + params.toString() : ''))
  }

  const resetToken = params.get('reset')
  if(resetToken){
    window._resetToken = resetToken
    openAuthModal('reset')
    switchAuthTab('reset')
    params.delete('reset')
    history.replaceState({}, '', window.location.pathname +
      (params.toString() ? '?' + params.toString() : ''))
  }

  // Returning from Stripe Checkout / Billing Portal, or an email "Open My Account".
  const billingParam = params.get('billing')
  const openAccount = params.get('account')
  if(billingParam){
    if(billingParam === 'success') showToast('Subscription active — thank you!')
    else if(billingParam === 'cancel') showToast('Checkout canceled. No charge was made.')
    params.delete('billing')
    history.replaceState({}, '', window.location.pathname +
      (params.toString() ? '?' + params.toString() : ''))
  }
  if(openAccount){
    params.delete('account')
    history.replaceState({}, '', window.location.pathname +
      (params.toString() ? '?' + params.toString() : ''))
  }

  await refreshAuth()
  updateAiWelcome()

  // After auth state is known, open the account menu if we returned from billing or
  // an email link, so the user lands on their plan/billing controls.
  if((billingParam || openAccount) && window.authUser){
    const menu = document.getElementById('account-menu')
    if(menu) menu.style.display = 'block'
  }
})()

// ──────────────────────────────────────────────────────────────────────────────
// Print polish. The Print button (and Ctrl+P) use the browser's print path, which
// the @media print stylesheet renders as a clean document. A print-only header
// (title, version names, date) is injected on beforeprint and removed on afterprint.
// ──────────────────────────────────────────────────────────────────────────────
window.hasRendered = window.hasRendered || false

function updatePrintButton(){
  const btn = document.getElementById('print-button')
  if(!btn) return
  if(window.hasRendered){
    btn.disabled = false
    btn.title = 'Print this comparison'
  } else {
    btn.disabled = true
    btn.title = 'Load a document first'
  }
}

// Names of the versions currently displayed (filled, not collapsed, not hidden).
function shownVersionNames(){
  const names = []
  for(let i = 0; i < docBlocks.length; i++){
    if(!docs[i]) continue
    const block = docBlocks[i]
    if(block.classList.contains('panel-collapsed')) continue
    if(block.style.display === 'none') continue
    names.push(docNicknames[i] || 'Version ' + (i + 1))
  }
  return names
}

// Build the print-only header at the top of the first page. Uses textContent only
// (version names are user-supplied filenames), so there is no HTML injection.
function buildPrintHeader(){
  let header = document.getElementById('print-header')
  if(!header){
    header = document.createElement('div')
    header.id = 'print-header'
    document.body.insertBefore(header, document.body.firstChild)
  }
  const names = shownVersionNames()
  let dateStr
  try {
    dateStr = new Date().toLocaleDateString(undefined,
      { year: 'numeric', month: 'long', day: 'numeric' })
  } catch(e) { dateStr = new Date().toISOString().substring(0, 10) }

  header.innerHTML = ''
  const t = document.createElement('div')
  t.className = 'print-title'; t.textContent = 'ContractsCompare comparison'
  const v = document.createElement('div')
  v.className = 'print-versions'
  v.textContent = 'Versions: ' + (names.length ? names.join('  ·  ') : '—')
  const d = document.createElement('div')
  d.className = 'print-date'; d.textContent = 'Printed: ' + dateStr
  header.append(t, v, d)
}
function removePrintHeader(){
  const h = document.getElementById('print-header')
  if(h) h.remove()
}

// Shown versions (filled, not collapsed, not hidden) as {index, name}.
function shownVersions(){
  const list = []
  for(let i = 0; i < docBlocks.length; i++){
    if(!docs[i]) continue
    const block = docBlocks[i]
    if(block.classList.contains('panel-collapsed')) continue
    if(block.style.display === 'none') continue
    list.push({ index: i, name: docNicknames[i] || 'Version ' + (i + 1) })
  }
  return list
}

// ── Print options: hide unticked versions and apply the content mode for the
// print only. Everything changed here is snapshotted and restored on afterprint. ──
let _printRestore = null
function applyPrintOptions(selected, mode){
  const snap = []
  const sel = new Set(selected)
  // Snapshot every doc-block's display, then hide any not selected.
  for(let i = 0; i < docBlocks.length; i++){
    snap.push({ el: docBlocks[i], val: docBlocks[i].style.display })
  }
  for(let i = 0; i < docBlocks.length; i++){
    if(docs[i] && !sel.has(i)){ docBlocks[i].style.display = 'none' }
  }
  // Apply the content mode to each selected version's descendants.
  for(const i of selected){
    const slot = docSlots[i]
    if(!slot) continue
    const els = slot.querySelectorAll('*')
    els.forEach(el => snap.push({ el, val: el.style.display }))
    if(mode === 'full'){
      els.forEach(el => { el.style.display = '' }) // reveal everything
    } else {
      // 'changes': collapse unchanged body paragraphs, keep headers + changed text
      els.forEach(el => {
        const tag = el.tagName
        if(tag === 'H1' || tag === 'H2'){ el.style.display = ''; return }
        if(el.classList && el.classList.contains('changed-paragraph')){ el.style.display = ''; return }
        if(el.querySelector && el.querySelector('ins, del')){ el.style.display = ''; return }
        if(tag === 'P'){ el.style.display = 'none' }
      })
    }
  }
  _printRestore = snap
}
function restorePrintOptions(){
  if(!_printRestore) return
  _printRestore.forEach(s => { s.el.style.display = s.val })
  _printRestore = null
}

// ── Print a clause analysis: build a standalone, print-only document with all
// four sections, then isolate it with the printing-analysis body class. ──
function buildAnalysisPrint(){
  const analysisEl = document.getElementById('ai-analysis')
  const last = window._lastAnalysis
  if(!analysisEl || !last) return false
  const existing = document.getElementById('analysis-print')
  if(existing) existing.remove()

  const container = document.createElement('div')
  container.id = 'analysis-print'

  let dateStr
  try {
    dateStr = new Date().toLocaleDateString(undefined,
      { year: 'numeric', month: 'long', day: 'numeric' })
  } catch(e) { dateStr = new Date().toISOString().substring(0, 10) }

  const title = document.createElement('div')
  title.className = 'ap-title'; title.textContent = 'Clause analysis'
  const date = document.createElement('div')
  date.className = 'ap-date'; date.textContent = 'Printed: ' + dateStr
  const meta = document.createElement('div')
  meta.className = 'ap-meta'
  meta.textContent = 'Analysis for: ' + last.sideLabel + '  ·  ' + last.mode
  const clauseBox = document.createElement('div')
  clauseBox.className = 'ap-clause'; clauseBox.textContent = last.clauseText
  container.append(title, date, meta, clauseBox)

  // All sections (every pane), labelled by its tab button text — not just the
  // active tab. textContent for headings; innerHTML for bodies keeps the redline.
  const panes = analysisEl.querySelectorAll('.ai-tab-pane')
  const tabBtns = analysisEl.querySelectorAll('.ai-tab')
  if(panes.length){
    panes.forEach((pane, idx) => {
      const sec = document.createElement('div'); sec.className = 'ap-section'
      const h = document.createElement('h2'); h.className = 'ap-heading'
      h.textContent = tabBtns[idx] ? tabBtns[idx].textContent.trim() : ('Section ' + (idx + 1))
      const body = document.createElement('div'); body.className = 'ap-body'
      body.innerHTML = pane.innerHTML
      body.querySelectorAll('.copy-btn, .suggested-clean').forEach(el => el.remove())
      sec.append(h, body)
      container.appendChild(sec)
    })
  } else {
    const body = document.createElement('div'); body.className = 'ap-body'
    body.innerHTML = analysisEl.innerHTML
    body.querySelectorAll('#ai-tabs, .ai-side-label, .copy-btn, .suggested-clean, ' +
      '.print-analysis-btn, .ai-free-left').forEach(el => el.remove())
    container.appendChild(body)
  }

  const foot = document.createElement('div')
  foot.className = 'ap-foot'
  foot.textContent = 'AI-generated analysis for review by a qualified lawyer; ' +
    'not legal advice.'
  container.appendChild(foot)

  document.body.appendChild(container)
  return true
}
function cleanupAnalysisPrint(){
  const c = document.getElementById('analysis-print')
  if(c) c.remove()
  document.body.classList.remove('printing-analysis')
}
function printAnalysis(){
  const result = document.getElementById('ai-result-state')
  if(!result || result.style.display === 'none') return // no analysis showing
  if(!buildAnalysisPrint()) return
  trackEvent('print_analysis')
  document.body.classList.add('printing-analysis')
  window.print()
}

// ── Consolidated cleanup so closing the print dialog always restores the screen. ──
function afterPrintCleanup(){
  removePrintHeader()
  restorePrintOptions()
  cleanupAnalysisPrint()
}
window.addEventListener('beforeprint', buildPrintHeader)
window.addEventListener('afterprint', afterPrintCleanup)
// Backup for browsers that don't fire afterprint reliably.
if(window.matchMedia){
  const mq = window.matchMedia('print')
  const onChange = (e) => { if(!e.matches) afterPrintCleanup() }
  if(mq.addEventListener) mq.addEventListener('change', onChange)
  else if(mq.addListener) mq.addListener(onChange)
}

// ── Print options modal ──
function openPrintOptions(shown){
  const modal = document.getElementById('print-options-modal')
  const list = document.getElementById('print-versions-list')
  if(!modal || !list) return
  list.innerHTML = ''
  shown.forEach(v => {
    const row = document.createElement('label')
    row.className = 'print-opt-check'
    const cb = document.createElement('input')
    cb.type = 'checkbox'; cb.checked = true
    cb.setAttribute('data-idx', String(v.index))
    const span = document.createElement('span')
    span.textContent = v.name
    row.append(cb, span)
    list.appendChild(row)
  })
  // Default content radio reflects the current on-screen state so printing without
  // touching it changes nothing: if unchanged paragraphs are currently collapsed,
  // default to "Changes only"; otherwise "Full text".
  const anyHidden = !!document.querySelector('#docs .doc p[style*="display: none"]')
  const def = anyHidden ? 'changes' : 'full'
  modal.querySelectorAll('input[name="print-mode"]').forEach(r => {
    r.checked = (r.value === def)
  })
  modal.style.display = 'block'
}
function closePrintOptions(){
  const modal = document.getElementById('print-options-modal')
  if(modal) modal.style.display = 'none'
}

;(function wirePrint(){
  const btn = document.getElementById('print-button')
  if(btn){
    btn.addEventListener('click', () => {
      if(btn.disabled) return
      const shown = shownVersions()
      if(shown.length <= 1){
        // One version (or none left shown) → print directly, current state.
        trackEvent('print_click')
        buildPrintHeader()
        window.print()
      } else {
        openPrintOptions(shown)
      }
    })
  }
  const modal = document.getElementById('print-options-modal')
  const closeBtn = document.getElementById('print-options-close')
  const cancelBtn = document.getElementById('print-options-cancel')
  const overlay = document.getElementById('print-options-overlay')
  const goBtn = document.getElementById('print-options-go')
  if(closeBtn) closeBtn.addEventListener('click', closePrintOptions)
  if(cancelBtn) cancelBtn.addEventListener('click', closePrintOptions)
  if(overlay) overlay.addEventListener('click', closePrintOptions)
  if(goBtn) goBtn.addEventListener('click', () => {
    if(!modal) return
    const checks = modal.querySelectorAll('#print-versions-list input[type="checkbox"]')
    const selected = []
    checks.forEach(c => { if(c.checked) selected.push(parseInt(c.getAttribute('data-idx'), 10)) })
    if(!selected.length) return // nothing ticked — keep the modal open
    const modeEl = modal.querySelector('input[name="print-mode"]:checked')
    const mode = modeEl ? modeEl.value : 'full'
    closePrintOptions()
    trackEvent('print_click')
    applyPrintOptions(selected, mode)
    buildPrintHeader()
    window.print()
  })
  updatePrintButton()
})()
// ── "More" overflow menu (Restart / Definitions / Print) ──
// Below 1150px these collapse into a dropdown toggled by the ⋯ button. The buttons
// keep their ids and handlers; only the container is restyled via CSS/this class.
;(function wireMoreMenu(){
  const moreBtn = document.getElementById('more-btn')
  const moreGroup = document.getElementById('more-group')
  if(!moreBtn || !moreGroup) return
  moreBtn.addEventListener('click', (e) => {
    e.stopPropagation()
    moreGroup.classList.toggle('open')
  })
  // Close when clicking away, or after choosing an action inside it.
  document.addEventListener('click', (e) => {
    if(!moreGroup.classList.contains('open')) return
    const wrap = document.getElementById('more-wrap')
    if(wrap && !wrap.contains(e.target)) moreGroup.classList.remove('open')
  })
  moreGroup.addEventListener('click', (e) => {
    if(e.target.closest('.nav-btn')) moreGroup.classList.remove('open')
  })
})()
