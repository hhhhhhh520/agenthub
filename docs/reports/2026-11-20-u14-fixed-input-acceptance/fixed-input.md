# 固定输入（Run 6/7/8 逐字相同）

```text
在项目目录创建一个极简待办清单网页（原生 HTML/CSS/JS，无第三方依赖），只拆 3 个代码任务，不要创建 PRD/文档任务，也不要为代码任务声明 outputSchema 或要求 JSON 产出： 1. index.html：必须包含 <h1>我的任务</h1>、<input id="task-input">、<button id="add-btn" type="button">添加</button>、<ul id="task-list"></ul>，并在 head 中引用 styles.css、在 body 末尾引用 app.js（前端工程师）。 2. styles.css：必须使用 .task-item、.task-item.completed、.task-text、.delete-btn，并为 #task-input、#add-btn、#task-list、.task-item 提供可见样式（前端工程师）。 3. app.js：必须用 document.getElementById('task-input' / 'add-btn' / 'task-list') 取元素；点击 #add-btn 时把输入值追加为 li.task-item（内含 input[type=checkbox] + span.task-text + button.delete-btn），支持勾选完成和删除，并用 localStorage 持久化（后端工程师）。 三个文件必须使用上面完全相同的 id 和 class，不得改名；index.html 必须引用 styles.css 和 app.js。任务依赖必须显式：styles.css 依赖 index.html，app.js 依赖 index.html 和 styles.css；执行每个任务前先读取依赖文件，并使用其中实际的 id/class，不得另起一套。每个任务只改自己声明的文件。产品经理只确认需求，不写文件。
```
