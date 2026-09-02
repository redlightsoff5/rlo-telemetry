# Deuda técnica conocida

Cosas que funcionan lo bastante bien para estar en producción y que sabemos que
no están terminadas. Cada entrada dice qué se observa, por qué no se arregló
todavía, y qué haría falta para cerrarla.

Una entrada aquí no es una excusa: es un compromiso de que el problema está
medido y localizado, no descubierto por un usuario.

---

## TD-01 · El detector de frenadas encuentra menos curvas de las que existen

**Observado.** En vuelta de carrera de Hungría 2026, la detección encuentra
**7 tramos de frenada para LEC y 6 para NOR de ~14 curvas** del circuito. En
Zandvoort FP1 la cobertura es mejor (10–11 de 14) pero tampoco completa. El
resultado es que *Braking overview* pinta bastantes `—`.

**Medido el 2026-08-22** con `peak_sustained_deceleration` ya en vigor. El
cambio a deceleración sostenida costó exactamente **1** valor de los 13
detectados; el resto de los huecos son anteriores y vienen del detector.

**Dónde.** `backend/app.py`, endpoint `/api/braking`. El algoritmo camina hacia
atrás desde el vértice buscando el primer toque de freno, y corta cuando
encuentra un hueco real de acelerador (>25 m sin frenar, o acelerador ≥ 80 %).
En vuelta de carrera un piloto llega a muchas curvas levantando en vez de
frenando, así que no hay ningún tramo que encontrar.

**El problema de fondo.** Ahora mismo el gráfico no distingue dos cosas
distintas:

* **no braking event** — el piloto no frenó ahí. Es un dato, y es interesante:
  significa que llegó levantando.
* **detection failure** — el piloto frenó y el algoritmo no lo encontró.

Las dos salen como `—`, que es honesto pero pobre: se está tirando información
real al mismo cubo que un fallo.

**Para cerrarla.** Separar los dos casos y etiquetarlos distinto en la tabla y
en el gráfico. Probablemente requiere:

1. comprobar si hubo *cualquier* muestra de freno en la ventana de la curva
   antes de decidir que no hay evento;
2. si la hubo pero el walk-back no la ató al vértice, marcarlo como fallo de
   detección y no como ausencia;
3. relajar el corte de 25 m / 80 % en vueltas de carrera, donde el patrón de
   aproximación es distinto al de una vuelta lanzada.

**No tocado a propósito** en la iteración del 2026-08-22: el encargo era
corregir la presentación, no el detector, y cambiar el algoritmo sin un plan de
validación propio habría movido números en toda la sección de frenadas.

---

## TD-02 · Una sesión sin datos publicados muestra la excepción cruda

**Observado.** Al abrir una sesión que acaba de terminar y cuyos datos F1
todavía no ha publicado, la aplicación devuelve HTTP 502 con el texto
`No se pudieron procesar las vueltas: The data you are trying to access has not
been loaded yet.` en lugar del mensaje que ya existe para ese caso
(`laps_unavailable_error`, que explica que F1 publica la telemetría un rato
después).

**Dónde.** `backend/api_v2.py::_prepare`. El `except
fastf1.exceptions.DataNotLoadedError` envuelve `load_session`, pero la excepción
la lanza `lap_frame(session)` una línea más abajo, que cae en el `except
Exception` genérico.

**Impacto.** Cosmético pero visible justo cuando más gente mira: en la hora
siguiente a una clasificación o una carrera.

**Para cerrarla.** Envolver también `lap_frame` en el mismo `except`. Es un
cambio de una línea; está sin hacer porque las iteraciones en las que apareció
tenían el alcance cerrado a otra cosa.

---

## TD-03 · El reparto instantáneo ICE / MGU-K no está identificado

**Observado.** El modelo energético estima la potencia del MGU-K como el residuo
de lo que el ICE no explica, y el mapa del ICE está casi **confundido** con el
área resistiva efectiva: un coche con más resistencia y un motor más eficiente
produce la misma traza de velocidad que uno con menos de las dos cosas.

**Medido el 2026-08-22.** Ajustando el área **por piloto** en el GP de Hungría
2026 salen **1,01 m² para NOR y 1,45 m² para PIA** — compañeros de equipo, mismo
coche, un 44 % de diferencia. Ajustando **por equipo** en Zandvoort los dos
coches caen dentro del 2–10 % en diez de once equipos.

**Consecuencia.** La energía **desplegada** queda a ±24–29 %, mientras que la
**recuperada** queda a ±11–12 % porque la limita el reglamento y no los
supuestos. El nivel absoluto del SoC no queda determinado en una vuelta de
clasificación.

**No es un fallo silencioso.** El parámetro se llama `cda_eff` y nunca «CdA», la
banda se publica por vuelta, el SoC se dibuja a trazos cuando sólo es relativo,
y una calibración que no se identifica baja la confianza. Ver
`docs/MODELO_ENERGETICO.md` § C y § G.

**Estado tras la fase 2 de validación (2026-08-23).** Reducida, no cerrada.
La calibración pasó a identificarse sobre **vueltas rápidas de clasificación**
en vez de vueltas de carrera, el área se ajusta por equipo con la eficiencia
térmica compartida por **familia de unidad de potencia** y regularizada hacia su
prior, y el desacuerdo entre compañeros bajó de hasta el 44 % a una **mediana
del 4–10 %** en seis circuitos. Pero el intervalo compatible del área sigue
siendo del orden del **±50 %** de su propio valor, así que el parámetro sigue
sin estar identificado y el despliegue sigue a ±28–40 %. Detalle en
`docs/VALIDACION_FASE2.md`.

**Para cerrarla.** Haría falta una fuente independiente del reparto: potencia de
la unidad de potencia publicada por la FIA, un canal de par, o telemetría de
equipo. Con el feed público actual no se puede, y ampliar el modelo sin esa
fuente sólo produciría números más precisos, no más ciertos.

---

## TD-04 · La calibración energética de Hungría 2026 no generaliza

**Observado.** En el GP de Hungría 2026 el área resistiva efectiva ajustada sale
implausiblemente grande (1,4–2,0 m², frente a 0,85–1,15 en Zandvoort), la
simulación libre de NOR diverge 37,6 km/h de RMSE, y en varios equipos el
residual de validación es 3–8 veces el de ajuste.

**Dónde.** `backend/energy.py::calibrate_team`, aplicado a las vueltas de
carrera de esa prueba.

**Por qué se sospecha.** Las vueltas de carrera de Hungría están gestionadas
—tráfico, cuidado de neumáticos, levantamientos— y el cierre energético las
satisface inflando la resistencia en vez de reconociendo que el piloto estaba
ahorrando. La densidad del aire (31 °C, 980 hPa) explica un 8 %, no un 70 %.

**No es un fallo silencioso.** La validación cruzada lo detecta, `identified`
vuelve `False`, la confianza de esas vueltas baja a LOW y el informe lo dice.

**CERRADA el 2026-08-23.** Era exactamente eso. La calibración ya no usa vueltas
de carrera: identifica sobre vueltas rápidas de clasificación filtradas por el
detector de lift & coast, por la ventana de tiempo respecto a la mejor vuelta
del propio piloto y por el reparto de conducción. En Hungría el área pasó de
1,4–2,0 m² a 0,59–1,03 m², el desacuerdo entre compañeros de hasta el 44 % a una
mediana del 7 %, y **Hungría es ahora el circuito que mejor cumple los objetivos
de publicación** — el único cuya carrera cae dentro de ±15 % en recuperación y
±20 % en despliegue.

Se arreglaron por el camino tres defectos que el cambio destapó: las vueltas de
calibración se estaban evaluando con la masa de combustible de la sesión de
destino (45 kg de más al calibrar clasificación para una carrera), el suelo de
«energía no suministrable» era el artefacto de enganche del canal de velocidad y
no error del modelo, y el límite de recarga por vuelta del artículo C5.2.10 no
se estaba imponiendo en absoluto.


---

## TD-05 · El modelo se niega a describir Spa

**Observado.** En la clasificación de Spa 2026 el modelo **rehúsa todas las
vueltas**: el recorrido energético reconstruido sale de 4,5 a 5,7 MJ y no cabe
en la ventana de 4 MJ del artículo C5.2.9. La carrera de Spa sí produce
resultados, pero con la peor banda de recuperación del panel (±31 %).

**Medido el 2026-08-23** sobre seis circuitos. Spa tiene el peor residual de
ajuste con diferencia: **5,6 %**, frente a 1,9–3,4 % en los otros cinco.

**Por qué.** Spa pasa el **31 % de la vuelta por encima de 290 km/h**, que es
donde la envolvente del artículo C5.2.8 recorta el despliegue y donde el modelo
del ICE es menos fiable: a régimen alto el techo de flujo de combustible es
plano, así que la potencia estimada del ICE se queda clavada en su máximo. Si
ese máximo es alto de más, el residuo se va a negativo y el modelo tiene que
inventar recuperación — que es justo lo que mide la restricción «phantom» del
ajuste, y en Spa no baja del 6 % a ninguna área resistiva.

**No es un fallo silencioso.** El modelo no publica un SoC malo: publica el
motivo y se para. Esa es la conducta buscada.

**Para cerrarla.** El mapa del ICE a régimen alto necesita algo mejor que «el
techo reglamentario de combustible por una eficiencia constante». Sin un canal
de par ni potencia publicada, la vía practicable es un modelo de eficiencia
dependiente del régimen ajustado sobre varios circuitos a la vez, con el
requisito de que la misma curva sirva para Spa y para Hungría. **No intentado en
esta iteración**: es una línea de investigación, no un ajuste.

---

## TD-06 · Tres lenguajes de selector para el mismo tipo de decisión

**Observado.** La aplicación resuelve "elige una de estas opciones" de tres
maneras distintas, y la que aparece no depende de la decisión sino de qué vista
se escribió antes:

* **`<select>` nativo** — 15 usos. Temporada / GP / sesión en el picker, regla
  de vuelta y vuelta manual en cada `lap-pick`, los cinco campos del formulario
  histórico, el sujeto del mapa, el piloto en Energía, el compuesto en
  Estrategia.
* **`segmented()`** — 44 usos repartidos por casi todas las vistas. Métrica,
  base, vista, estado, modo… siempre entre 2 y 4 opciones.
* **`searchableMulti()`** — 2 usos, ambos para "añadir pilotos de la sesión
  actual" en el workspace de telemetría.

**El problema.** En una misma tarjeta conviven los tres. En *Vueltas
comparadas* hay un `<select>` de referencia, un `<select>` de regla por serie,
un `<select>` de vuelta manual, un `searchableMulti` para añadir pilotos y un
formulario histórico entero de `<select>`s — cinco controles con tres estéticas
y tres comportamientos de teclado para decisiones que el usuario percibe como la
misma familia. El coste no es estético: el usuario no puede predecir dónde
buscar ni cómo se va a comportar lo que encuentre.

**Medido el 2026-08-27** contando usos en `frontend/js`. Ninguno de los tres
controles está mal implementado por separado; lo que falta es una regla que diga
cuál toca.

**Regla de consolidación propuesta** (para una iteración futura, no para ésta):

1. **2–4 opciones mutuamente excluyentes, todas nombrables en una palabra** →
   `segmented()`. Es el caso de "métrica", "base", "vista", "estado".
2. **5 o más opciones, o una lista que crece con los datos** → `<select>`
   nativo, con `aria-label`. Es el caso de temporada, GP, sesión, vuelta manual,
   piloto.
3. **Selección múltiple sobre un catálogo** → `searchableMulti()`. Es el caso de
   "añadir pilotos" y de cualquier futura selección de varios elementos.
4. La **referencia** de una comparación es un caso de (2), no de (1), aunque a
   veces haya sólo dos series: la lista crece con la selección.

**Para cerrarla.** Aplicar la regla vista por vista y unificar el aspecto de
`<select>` con el de `segmented()` en `components.css`. Se dejó sin hacer a
propósito en la iteración del 2026-08-27: el encargo era cerrar la orientación y
tres defectos de identidad de series, y un refactor transversal de selectores
habría tocado casi todas las vistas sin ninguna prueba que lo respaldara.

---

## TD-07 · Dos vueltas del mismo piloto en la misma sesión colisionan — CERRADA

**Observado.** Seleccionar `ALO · Q · V8` y `ALO · Q · V5` en el workspace de
telemetría produce **una sola serie**, no dos. La segunda sustituye a la
primera en silencio: no hay error, no hay aviso, y el sujeto del análisis pasa a
ser la última que se eligió.

**Medido el 2026-09-02** con las dos vueltas puestas en la URL. La línea de
contexto mostró `ALO · Silverstone · Q · V5` y el selector una única fila.

**Dónde.** `frontend/js/telemetryModel.js::sourceKey`, que es
`sessionKey(sessionRef) + ":" + driver`. El workspace guarda las fuentes en un
`Map` con esa clave, así que dos vueltas del mismo piloto en la misma sesión son
la misma entrada. `openIn.js::addToComparison` aplica la misma identidad y
rechaza la segunda explícitamente.

**Por qué es así.** La clave se diseñó cuando una comparación era «este piloto
contra aquel»: dentro de una sesión un piloto no puede aparecer dos veces, y
entre temporadas el año ya distingue. La identidad de SERIE
(`year:evento:rN:sesión:piloto:VUELTA`) sí incluye la vuelta y es correcta; es la
clave de FUENTE la que se quedó corta.

**Qué bloquea.**

* comparar dos vueltas de un mismo piloto en una clasificación — el caso más
  pedido de todos;
* comparar la Vuelta Ideal con la vuelta real que la origina;
* cualquier análisis de consistencia vuelta a vuelta dentro de una sesión.

**Para cerrarla.** Llevar `sourceKey` a la identidad completa de la vuelta
(incluyendo regla y número) y revisar los sitios que asumen «un piloto, una
fila»: el selector de referencia, el picker de pilotos de la sesión actual, el
mapa de `currentKeys`, y el rechazo de duplicados de `addToComparison`. No es un
cambio grande, pero toca la identidad de la selección, y hacerlo en medio de la
Traza de Carrera habría mezclado dos cosas que fallan de maneras distintas.

**No tocado a propósito** en la iteración del 2026-09-02: el encargo era la
Traza de Carrera, y esto es un defecto del modelo de selección de telemetría.

**CERRADA el 2026-09-02.** La causa era exactamente la descrita: `sourceKey` era
`sesión + piloto`. Se separó en dos identidades que antes eran una sola:

* `seriesPrefix` — `año:evento:rN:sesión:piloto`, la mitad de la identidad de
  SERIE que ya está decidida antes de saber la vuelta. `resolvedSeriesId` se
  sigue componiendo de esto más la vuelta, así que el ID estable que usan el
  backend, foco/ocultar, la tabla de curvas, el G-G y el sujeto del mapa **no
  cambió ni un byte**.
* `sourceKey` — la identidad de la SELECCIÓN, que ahora incluye la regla y, si
  es manual, el número de vuelta. `ALO:manual:5` y `ALO:manual:8` son dos
  selecciones; `ALO:fastest` es una, resuelva donde resuelva.

Cambiar de vuelta deja de ser una edición de una serie y pasa a ser otra serie:
`rekeySource` mueve todo lo que colgaba de la clave vieja y rechaza el cambio si
chocaría con una selección ya en pantalla. La parrilla de vueltas AÑADE en vez
de sobrescribir el único hueco del piloto, y `addToComparison` deduplica por
vuelta exacta en lugar de por piloto.

Los adaptadores de la ruta rápida de misma sesión (`lapcompare`, `dominance`,
`liftcoast`) devuelven arrays indexados por abreviatura, que deja de ser única
con dos vueltas de un piloto; se emparejan ahora por piloto Y vuelta, cayendo a
sólo piloto únicamente cuando ese piloto aportó una sola selección. La ruta
rápida se conservó: los endpoints ya devolvían las dos entradas, el colapso
estaba sólo en el cliente.

Dos vueltas de un piloto siguen costando **una sola carga de sesión**, igual que
dos pilotos distintos.
